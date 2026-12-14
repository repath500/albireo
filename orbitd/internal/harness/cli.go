package harness

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/repath500/albireo/orbitd/internal/protocol"
)

type CLISpec struct {
	Binary string
	Args   []string
	Env    []string
}

// CLISpecs are non-interactive invocations using each harness's documented
// scriptable interface. JSON modes are preferred where one exists. Every placeholder
// can be overridden on the VM with ORBITD_<HARNESS>_CMD (shell-split command).
var CLISpecs = map[string]CLISpec{
	// Documented non-interactive entry points (see HARNESSES.md). JSON modes are
	// preferred where the harness exposes them; the runner degrades unknown JSON
	// shapes to text rather than dropping output.
	"hermes":   {Binary: "hermes", Args: []string{"chat", "--oneshot", "--format", "stream-json", "--model", "{model}", "-q", "{prompt}"}},
	"openclaw": {Binary: "openclaw", Args: []string{"agent", "--local", "--agent", "main", "--message", "{prompt}", "--model", "{model}", "--json", "--timeout", "600"}},
	"goose":    {Binary: "goose", Args: []string{"run", "--no-session", "--output-format", "stream-json", "--model", "{model}", "-t", "{prompt}"}},
	"opencode": {Binary: "opencode", Args: []string{"run", "--format", "json", "--model", "{model}", "{prompt}"}},
	"pi":       {Binary: "pi", Args: []string{"--mode", "json", "--model", "{model}", "--", "{prompt}"}},
	"fx":       {Binary: "fx", Args: []string{"ask", "--json", "--", "{prompt}"}},
}

type CLIHarness struct {
	name        string
	spec        CLISpec
	mu          sync.Mutex
	runs        map[string]context.CancelFunc
	versionOnce sync.Once
	version     string
}

func NewCLI(name string) (*CLIHarness, error) {
	spec, ok := CLISpecs[name]
	if !ok {
		return nil, fmt.Errorf("unknown external harness %q", name)
	}
	if override := os.Getenv("ORBITD_" + strings.ToUpper(name) + "_CMD"); override != "" {
		parts := strings.Fields(override)
		if len(parts) > 0 {
			spec.Binary, spec.Args = parts[0], append(parts[1:], "{prompt}")
		}
	}
	return &CLIHarness{name: name, spec: spec, runs: map[string]context.CancelFunc{}}, nil
}

func (h *CLIHarness) Info() Info {
	h.versionOnce.Do(func() {
		h.version = "unavailable"
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if path, err := exec.LookPath(h.spec.Binary); err == nil {
			cmd := exec.CommandContext(ctx, path, "--version")
			if out, err := cmd.CombinedOutput(); err == nil {
				h.version = strings.TrimSpace(strings.Split(string(out), "\n")[0])
				if h.version == "" {
					h.version = "installed"
				}
			} else {
				h.version = "installed"
			}
		}
	})
	return Info{
		Harness:      h.name,
		Version:      h.version,
		Capabilities: []string{"chat", "cli-text-fallback", "structured-json", "stop"},
	}
}

func (h *CLIHarness) Stop(runID string) {
	h.mu.Lock()
	cancel := h.runs[runID]
	h.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

type cliParseState struct {
	lastToolByName map[string]string
	textParts      map[string]string
	reasonParts    map[string]string
	inputTokens    int
	outputTokens   int
	costUSD        float64
	sawUsage       bool
	currentStep    string
}

func newCLIParseState() *cliParseState {
	return &cliParseState{lastToolByName: map[string]string{}, textParts: map[string]string{}, reasonParts: map[string]string{}}
}

func asString(v any) string      { s, _ := v.(string); return s }
func asMap(v any) map[string]any { m, _ := v.(map[string]any); return m }
func asArray(v any) []any        { a, _ := v.([]any); return a }
func asInt(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case json.Number:
		x, _ := n.Int64()
		return int(x)
	default:
		return 0
	}
}
func asFloat(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case json.Number:
		x, _ := n.Float64()
		return x
	default:
		return 0
	}
}
func asBool(v any) bool { b, _ := v.(bool); return b }

func deltaPart(parts map[string]string, key, text string) string {
	if text == "" {
		return ""
	}
	old := parts[key]
	parts[key] = text
	if old == "" {
		return text
	}
	if strings.HasPrefix(text, old) {
		return strings.TrimPrefix(text, old)
	}
	// Some harnesses send chunks rather than cumulative values. If neither string
	// contains the other, the safest rendering is to append the chunk as-written.
	if strings.Contains(text, old) || strings.Contains(old, text) {
		return ""
	}
	return text
}

// processJSONLine translates the documented JSON/JSONL modes of supported
// harnesses. It returns false for plain-text lines so the caller can use the
// text fallback. Unknown JSON shapes are deliberately consumed without output;
// strict harnesses keep diagnostics on stderr, where they become reasoning text.
func (h *CLIHarness) processJSONLine(line string, state *cliParseState, emit func(protocol.RunEvent)) bool {
	var ev map[string]any
	if err := json.Unmarshal([]byte(line), &ev); err != nil {
		return false
	}
	typ := asString(ev["type"])

	switch h.name {
	case "hermes":
		switch typ {
		case "text":
			if text := asString(ev["text"]); text != "" {
				emit(protocol.RunEvent{Kind: "text.delta", Text: text})
			}
		case "thinking", "reasoning":
			if text := asString(ev["text"]); text != "" {
				emit(protocol.RunEvent{Kind: "reasoning.delta", Text: text})
			}
		case "tool_use":
			name := asString(ev["name"])
			id := asString(ev["id"])
			if id == "" {
				id = RandomID("call")
			}
			state.lastToolByName[name] = id
			emit(protocol.RunEvent{Kind: "tool.call", CallID: id, Name: name, Input: asMap(ev["input"])})
		case "tool_result":
			name := asString(ev["name"])
			id := state.lastToolByName[name]
			if id == "" {
				id = RandomID("call")
			}
			emit(protocol.RunEvent{Kind: "tool.result", CallID: id, OK: !asBool(ev["is_error"]), Output: ev["output"], MS: int64(asInt(ev["duration_ms"]))})
		case "result":
			tokens := asMap(ev["tokens"])
			state.inputTokens += asInt(tokens["input"])
			state.outputTokens += asInt(tokens["output"])
			state.sawUsage = true
			if e := asString(ev["error"]); e != "" {
				emit(protocol.RunEvent{Kind: "error", Message: e})
			}
		}
		return true

	case "goose":
		switch typ {
		case "message":
			msg := asMap(ev["message"])
			role := asString(msg["role"])
			mid := asString(msg["id"])
			for _, blockv := range asArray(msg["content"]) {
				block := asMap(blockv)
				bt := asString(block["type"])
				switch bt {
				case "text":
					if role == "assistant" {
						if d := deltaPart(state.textParts, mid+asString(block["id"]), asString(block["text"])); d != "" {
							emit(protocol.RunEvent{Kind: "text.delta", Text: d})
						}
					}
				case "thinking":
					if d := deltaPart(state.reasonParts, mid+asString(block["id"]), asString(block["text"])); d != "" {
						emit(protocol.RunEvent{Kind: "reasoning.delta", Text: d})
					}
				case "toolRequest", "tool_use":
					id := asString(block["id"])
					if id == "" {
						id = RandomID("call")
					}
					name := asString(block["name"])
					input := asMap(block["input"])
					if len(input) == 0 {
						input = asMap(block["arguments"])
					}
					state.lastToolByName[id] = id
					emit(protocol.RunEvent{Kind: "tool.call", CallID: id, Name: name, Input: input})
				case "toolResponse", "tool_result":
					id := asString(block["toolRequestId"])
					if id == "" {
						id = asString(block["tool_use_id"])
					}
					if id == "" {
						id = asString(block["id"])
					}
					emit(protocol.RunEvent{Kind: "tool.result", CallID: id, OK: !asBool(block["isError"]), Output: block["content"]})
				}
			}
		case "notification":
			if text := asString(ev["message"]); text != "" {
				emit(protocol.RunEvent{Kind: "reasoning.delta", Text: text + "\n"})
			}
		case "error":
			emit(protocol.RunEvent{Kind: "error", Message: asString(ev["error"])})
		case "complete":
			total := asInt(ev["total_tokens"])
			if total > 0 {
				state.inputTokens += total
				state.sawUsage = true
			}
		}
		return true

	case "opencode":
		part := asMap(ev["part"])
		switch typ {
		case "step_start":
			emit(protocol.RunEvent{Kind: "step.start", StepID: asString(part["id"]), Title: "OpenCode step"})
		case "text":
			if d := deltaPart(state.textParts, asString(part["id"]), asString(part["text"])); d != "" {
				emit(protocol.RunEvent{Kind: "text.delta", Text: d})
			}
		case "reasoning":
			if d := deltaPart(state.reasonParts, asString(part["id"]), asString(part["text"])); d != "" {
				emit(protocol.RunEvent{Kind: "reasoning.delta", Text: d})
			}
		case "tool_use":
			id := asString(part["callID"])
			if id == "" {
				id = RandomID("call")
			}
			name := asString(part["tool"])
			st := asMap(part["state"])
			emit(protocol.RunEvent{Kind: "tool.call", CallID: id, Name: name, Input: asMap(st["input"])})
			ok := asString(st["status"]) == "completed"
			tm := asMap(st["time"])
			ms := int64(asInt(tm["end"]) - asInt(tm["start"]))
			emit(protocol.RunEvent{Kind: "tool.result", CallID: id, OK: ok, Output: st["output"], MS: ms})
		case "step_finish":
			tokens := asMap(part["tokens"])
			state.inputTokens += asInt(tokens["input"])
			state.outputTokens += asInt(tokens["output"])
			state.costUSD += asFloat(part["cost"])
			state.sawUsage = true
			emit(protocol.RunEvent{Kind: "step.end", StepID: asString(part["id"]), Status: "ok"})
		case "error":
			msg := asString(ev["message"])
			if msg == "" {
				msg = asString(asMap(ev["error"])["message"])
			}
			if msg == "" {
				msg = "opencode error"
			}
			emit(protocol.RunEvent{Kind: "error", Message: msg})
		}
		return true

	case "pi":
		switch typ {
		case "turn_start":
			state.currentStep = RandomID("step")
			emit(protocol.RunEvent{Kind: "step.start", StepID: state.currentStep, Title: "Pi turn"})
		case "turn_end":
			if state.currentStep == "" {
				state.currentStep = RandomID("step")
			}
			emit(protocol.RunEvent{Kind: "step.end", StepID: state.currentStep, Status: "ok"})
		case "message_update":
			ame := asMap(ev["assistantMessageEvent"])
			switch asString(ame["type"]) {
			case "text_delta":
				emit(protocol.RunEvent{Kind: "text.delta", Text: asString(ame["delta"])})
			case "thinking_delta", "reasoning_delta":
				emit(protocol.RunEvent{Kind: "reasoning.delta", Text: asString(ame["delta"])})
			}
		case "tool_execution_start":
			id := asString(ev["toolCallId"])
			emit(protocol.RunEvent{Kind: "tool.call", CallID: id, Name: asString(ev["toolName"]), Input: asMap(ev["args"])})
		case "tool_execution_end":
			id := asString(ev["toolCallId"])
			emit(protocol.RunEvent{Kind: "tool.result", CallID: id, OK: !asBool(ev["isError"]), Output: ev["result"]})
		case "agent_end":
			usage := asMap(ev["usage"])
			state.inputTokens += asInt(usage["input"])
			state.outputTokens += asInt(usage["output"])
			state.sawUsage = state.inputTokens+state.outputTokens > 0
		}
		return true

	case "fx":
		// fx ask --json emits one final object rather than JSONL progress.
		if out := asString(ev["final_output"]); out != "" {
			for _, tv := range asArray(ev["tool_calls"]) {
				tool := asMap(tv)
				id := RandomID("call")
				name := asString(tool["name"])
				emit(protocol.RunEvent{Kind: "tool.call", CallID: id, Name: name, Input: tool})
				emit(protocol.RunEvent{Kind: "tool.result", CallID: id, OK: asString(tool["status"]) == "success", Output: tool})
			}
			emit(protocol.RunEvent{Kind: "text.delta", Text: out})
		} else if out := asString(ev["output"]); out != "" {
			emit(protocol.RunEvent{Kind: "text.delta", Text: out})
		}
		usage := asMap(ev["usage"])
		state.inputTokens += asInt(usage["input_tokens"])
		state.outputTokens += asInt(usage["output_tokens"])
		state.sawUsage = true
		if e := asString(ev["error"]); e != "" {
			emit(protocol.RunEvent{Kind: "error", Message: e})
		}
		return true
	}

	// OpenClaw's exact stable JSON shape is still version-dependent. Common
	// shapes carry either {type:"text",text} or a terminal {reply|output,error}.
	if typ == "text" || typ == "thinking" || typ == "error" {
		text := asString(ev["text"])
		if text == "" {
			text = asString(ev["message"])
		}
		if typ == "text" {
			emit(protocol.RunEvent{Kind: "text.delta", Text: text})
		}
		if typ == "thinking" {
			emit(protocol.RunEvent{Kind: "reasoning.delta", Text: text})
		}
		if typ == "error" {
			emit(protocol.RunEvent{Kind: "error", Message: text})
		}
		return true
	}
	if reply := asString(ev["reply"]); reply != "" {
		emit(protocol.RunEvent{Kind: "text.delta", Text: reply})
		return true
	}
	if out := asString(ev["output"]); out != "" {
		emit(protocol.RunEvent{Kind: "text.delta", Text: out})
		return true
	}
	return true
}

const maxPromptArgvBytes = 64 * 1024

func cliArgsForPrompt(specArgs []string, prompt, model string, promptViaStdin bool) []string {
	args := make([]string, 0, len(specArgs))
	for _, a := range specArgs {
		if promptViaStdin && a == "{prompt}" {
			// Most harness CLIs accept a bare prompt on standard input when the
			// positional/flag prompt is omitted. Drop the now-dangling value flag
			// as well; separators such as "--" are harmless and are retained.
			if len(args) > 0 && strings.HasPrefix(args[len(args)-1], "-") && args[len(args)-1] != "--" {
				args = args[:len(args)-1]
			}
			continue
		}
		a = strings.ReplaceAll(a, "{prompt}", prompt)
		a = strings.ReplaceAll(a, "{model}", model)
		args = append(args, a)
	}
	return args
}

func killProcessGroupOnCancel(ctx context.Context, cmd *exec.Cmd) func() {
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			if cmd.Process != nil {
				// Negative PID targets the process group created with Setpgid, so
				// shell wrappers cannot orphan their children on stop/timeout.
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			}
		case <-done:
		}
	}()
	return func() { close(done) }
}

func (h *CLIHarness) Run(ctx context.Context, req RunRequest, emit func(protocol.RunEvent)) error {
	path, err := exec.LookPath(h.spec.Binary)
	if err != nil {
		return fmt.Errorf("%s CLI not found in PATH: %w", h.spec.Binary, err)
	}
	args := make([]string, 0, len(h.spec.Args))
	prompt := req.Prompt
	if len(req.History) > 0 {
		var transcript strings.Builder
		transcript.WriteString("Conversation so far:\n")
		for _, turn := range req.History {
			if turn.Role == "user" || turn.Role == "assistant" {
				role := "User"
				if turn.Role == "assistant" {
					role = "Assistant"
				}
				transcript.WriteString(role)
				transcript.WriteString(": ")
				transcript.WriteString(turn.Text)
				transcript.WriteString("\n")
			}
		}
		transcript.WriteString("\nCurrent user message:\n")
		transcript.WriteString(req.Prompt)
		prompt = transcript.String()
	}
	model := req.Model
	if model == "" {
		model = "mira"
	}
	promptViaStdin := len(prompt) > maxPromptArgvBytes
	args = cliArgsForPrompt(h.spec.Args, prompt, model, promptViaStdin)
	runCtx, cancel := context.WithCancel(ctx)
	h.mu.Lock()
	h.runs[req.RunID] = cancel
	h.mu.Unlock()
	defer func() { h.mu.Lock(); delete(h.runs, req.RunID); h.mu.Unlock(); cancel() }()

	cmd := exec.CommandContext(runCtx, path, args...)
	cmd.Dir = req.Workspace
	cmd.Env = SanitizedChildEnv(h.spec.Env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if promptViaStdin {
		cmd.Stdin = strings.NewReader(prompt)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}

	stepID := RandomID("step")
	callID := RandomID("call")
	emit(protocol.RunEvent{Kind: "step.start", StepID: stepID, Title: "Run " + h.name + " CLI"})
	emit(protocol.RunEvent{Kind: "tool.call", CallID: callID, StepID: stepID, Name: "harness.exec", Input: map[string]any{"binary": h.spec.Binary, "args": redactPromptlessArgs(args, prompt)}})
	start := time.Now()
	if err := cmd.Start(); err != nil {
		return err
	}
	stopGroupWatcher := killProcessGroupOnCancel(runCtx, cmd)
	defer stopGroupWatcher()

	var wg sync.WaitGroup
	var outputMu sync.Mutex
	state := newCLIParseState()
	var fxStdout strings.Builder
	scan := func(in *bufio.Scanner, stderrStream bool) {
		defer wg.Done()
		for in.Scan() {
			line := in.Text()
			outputMu.Lock()
			if stderrStream {
				emit(protocol.RunEvent{Kind: "reasoning.delta", Text: line + "\n"})
			} else if h.name == "fx" {
				fxStdout.WriteString(line)
				fxStdout.WriteByte('\n')
			} else if !h.processJSONLine(line, state, emit) {
				emit(protocol.RunEvent{Kind: "text.delta", Text: line + "\n"})
			}
			outputMu.Unlock()
		}
	}
	outScan := bufio.NewScanner(stdout)
	errScan := bufio.NewScanner(stderr)
	outScan.Buffer(make([]byte, 4096), 1024*1024)
	errScan.Buffer(make([]byte, 4096), 1024*1024)
	wg.Add(2)
	go scan(outScan, false)
	go scan(errScan, true)
	waitErr := cmd.Wait()
	wg.Wait()
	if h.name == "fx" {
		outputMu.Lock()
		raw := strings.TrimSpace(fxStdout.String())
		if raw != "" && !h.processJSONLine(raw, state, emit) {
			emit(protocol.RunEvent{Kind: "text.delta", Text: raw})
		}
		outputMu.Unlock()
	}
	ms := time.Since(start).Milliseconds()
	if waitErr != nil {
		if errors.Is(runCtx.Err(), context.Canceled) {
			emit(protocol.RunEvent{Kind: "tool.result", CallID: callID, OK: false, MS: ms, Output: "stopped"})
			emit(protocol.RunEvent{Kind: "step.end", StepID: stepID, Status: "error"})
			return context.Canceled
		}
		emit(protocol.RunEvent{Kind: "tool.result", CallID: callID, OK: false, MS: ms, Output: waitErr.Error()})
		emit(protocol.RunEvent{Kind: "step.end", StepID: stepID, Status: "error"})
		emit(protocol.RunEvent{Kind: "error", Message: waitErr.Error()})
		return waitErr
	}
	emit(protocol.RunEvent{Kind: "tool.result", CallID: callID, OK: true, MS: ms, Output: map[string]any{"exitCode": 0}})
	emit(protocol.RunEvent{Kind: "step.end", StepID: stepID, Status: "ok"})
	if req.OnUsage != nil {
		outputMu.Lock()
		usage := protocol.Usage{InputTokens: state.inputTokens, OutputTokens: state.outputTokens, CostUSD: state.costUSD, BilledTo: BilledTo(req.Model)}
		outputMu.Unlock()
		req.OnUsage(usage)
	}
	return nil
}

func redactPromptlessArgs(args []string, prompt string) []string {
	out := make([]string, len(args))
	for i, a := range args {
		if a == prompt {
			out[i] = "<prompt>"
		} else {
			out[i] = a
		}
	}
	return out
}
