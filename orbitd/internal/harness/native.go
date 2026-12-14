package harness

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/repath500/albireo/orbitd/internal/protocol"
)

type Native struct {
	BaseURL    string
	APIKey     string
	Workspace  string
	Secrets    SecretGetter
	Crons      CronCreator
	HTTPClient *http.Client
	MaxSteps   int

	mu   sync.Mutex
	runs map[string]context.CancelFunc
}

func NewNative(baseURL, apiKey, workspace string, secrets SecretGetter, crons CronCreator) *Native {
	return &Native{
		BaseURL: strings.TrimRight(baseURL, "/"), APIKey: apiKey, Workspace: workspace,
		Secrets: secrets, Crons: crons, HTTPClient: &http.Client{Timeout: 3 * time.Minute}, MaxSteps: 8,
		runs: map[string]context.CancelFunc{},
	}
}

func (n *Native) Info() Info {
	return Info{
		Harness:      "native",
		Version:      "orbitd-native-v0",
		Capabilities: []string{"chat", "streaming", "tools", "web_search_exa", "crawling_exa", "shell.exec", "fs.read", "fs.write", "cron.create", "spawn_subagent"},
	}
}

func (n *Native) Stop(runID string) {
	n.mu.Lock()
	cancel := n.runs[runID]
	n.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

type chatMessage struct {
	Role       string         `json:"role"`
	Content    string         `json:"content,omitempty"`
	ToolCalls  []chatToolCall `json:"tool_calls,omitempty"`
	ToolCallID string         `json:"tool_call_id,omitempty"`
	Name       string         `json:"name,omitempty"`
}

type chatToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type chatUsage struct {
	PromptTokens     int     `json:"prompt_tokens"`
	CompletionTokens int     `json:"completion_tokens"`
	CostUSD          float64 `json:"cost_usd"`
	CostUSDAlt       float64 `json:"costUsd"`
	Cost             float64 `json:"cost"`
}

func usageCost(u chatUsage) float64 {
	if u.CostUSD != 0 {
		return u.CostUSD
	}
	if u.CostUSDAlt != 0 {
		return u.CostUSDAlt
	}
	return u.Cost
}

type chatRequest struct {
	Model    string          `json:"model"`
	Messages []chatMessage   `json:"messages"`
	Tools    []any           `json:"tools,omitempty"`
	Stream   bool            `json:"stream"`
	Usage    map[string]bool `json:"usage,omitempty"`
}

func (n *Native) endpoint() string {
	base := strings.TrimRight(n.BaseURL, "/")
	if strings.HasSuffix(base, "/chat/completions") {
		return base
	}
	if strings.HasSuffix(base, "/v1") {
		return base + "/chat/completions"
	}
	return base + "/v1/chat/completions"
}

func (n *Native) Run(ctx context.Context, req RunRequest, emit func(protocol.RunEvent)) error {
	if n.BaseURL == "" {
		return errors.New("ALBIREO_BASE_URL is not configured")
	}
	if n.APIKey == "" {
		return errors.New("ALBIREO_VM_KEY is not configured")
	}
	runCtx, cancel := context.WithCancel(ctx)
	n.mu.Lock()
	n.runs[req.RunID] = cancel
	n.mu.Unlock()
	defer func() { n.mu.Lock(); delete(n.runs, req.RunID); n.mu.Unlock(); cancel() }()

	var emitMu sync.Mutex
	safeEmit := func(ev protocol.RunEvent) { emitMu.Lock(); emit(ev); emitMu.Unlock() }

	model := req.Model
	if model == "" {
		model = "mira"
	}
	systemPrompt := nativeSystemPrompt
	if strings.TrimSpace(req.Persona) != "" {
		systemPrompt += "\n\nUser persona and preferences:\n" + strings.TrimSpace(req.Persona)
	}
	messages := []chatMessage{{Role: "system", Content: systemPrompt}}
	for _, turn := range req.History {
		if (turn.Role == "user" || turn.Role == "assistant") && strings.TrimSpace(turn.Text) != "" {
			messages = append(messages, chatMessage{Role: turn.Role, Content: turn.Text})
		}
	}
	if len(req.Attachments) > 0 {
		names := make([]string, 0, len(req.Attachments))
		for _, a := range req.Attachments {
			names = append(names, a.Name+" ("+a.Mime+")")
		}
		messages = append(messages, chatMessage{Role: "system", Content: "The user attached files in the Orbit UI; direct file access is not implemented in v0. Attachment names: " + strings.Join(names, ", ")})
	}
	messages = append(messages, chatMessage{Role: "user", Content: req.Prompt})

	var total chatUsage
	maxSteps := n.MaxSteps
	if maxSteps <= 0 {
		maxSteps = 8
	}
	for stepNum := 1; stepNum <= maxSteps; stepNum++ {
		if err := runCtx.Err(); err != nil {
			return err
		}
		stepID := fmt.Sprintf("step_%s_%d", strings.TrimPrefix(req.RunID, "run_"), stepNum)
		safeEmit(protocol.RunEvent{Kind: "step.start", StepID: stepID, Title: fmt.Sprintf("Agent step %d", stepNum)})
		msg, usage, err := n.streamChat(runCtx, model, messages, nativeTools(), safeEmit)
		total.PromptTokens += usage.PromptTokens
		total.CompletionTokens += usage.CompletionTokens
		total.CostUSD += usageCost(usage)
		if err != nil {
			safeEmit(protocol.RunEvent{Kind: "step.end", StepID: stepID, Status: "error"})
			if errors.Is(err, context.Canceled) {
				return context.Canceled
			}
			safeEmit(protocol.RunEvent{Kind: "error", Message: err.Error()})
			return err
		}
		safeEmit(protocol.RunEvent{Kind: "step.end", StepID: stepID, Status: "ok"})
		messages = append(messages, msg)
		if len(msg.ToolCalls) == 0 {
			if req.OnUsage != nil {
				cost := total.CostUSD
				req.OnUsage(protocol.Usage{InputTokens: total.PromptTokens, OutputTokens: total.CompletionTokens, CostUSD: cost, BilledTo: BilledTo(model)})
			}
			return nil
		}

		var spawnWG sync.WaitGroup
		var messageMu sync.Mutex
		for _, call := range msg.ToolCalls {
			call := call
			if canonicalToolName(call.Function.Name) == "spawn_subagent" {
				spawnWG.Add(1)
				go func() {
					defer spawnWG.Done()
					result, ok, ms := n.executeTool(runCtx, req, call, safeEmit)
					messageMu.Lock()
					appendToolMessage(&messages, call, result, ok)
					messageMu.Unlock()
					_ = ms
				}()
			} else {
				result, ok, _ := n.executeTool(runCtx, req, call, safeEmit)
				messageMu.Lock()
				appendToolMessage(&messages, call, result, ok)
				messageMu.Unlock()
			}
		}
		spawnWG.Wait()
	}
	err := errors.New("agent stopped after maximum tool steps")
	safeEmit(protocol.RunEvent{Kind: "error", Message: err.Error()})
	return err
}

const nativeSystemPrompt = `You are Orbit Native, the reference general agent inside an Albireo Orbit VM.
Be concise, use tools when they materially improve the answer, cite web sources with [n], and write files only inside /workspace.
You can create cron jobs when the user asks for schedules and spawn subagents for independent parallel research.`

func appendToolMessage(messages *[]chatMessage, call chatToolCall, result string, ok bool) {
	content := result
	if !ok {
		content = "error: " + content
	}
	if len(content) > 24000 {
		content = content[:24000] + "\n… truncated"
	}
	*messages = append(*messages, chatMessage{Role: "tool", ToolCallID: call.ID, Name: call.Function.Name, Content: content})
}

type streamChunk struct {
	Choices []struct {
		Delta struct {
			Content          string `json:"content"`
			ReasoningContent string `json:"reasoning_content"`
			Reasoning        string `json:"reasoning"`
			ToolCalls        []struct {
				Index    int    `json:"index"`
				ID       string `json:"id"`
				Type     string `json:"type"`
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		} `json:"delta"`
	} `json:"choices"`
	Usage *chatUsage `json:"usage"`
}

func (n *Native) streamChat(ctx context.Context, model string, messages []chatMessage, tools []any, emit func(protocol.RunEvent)) (chatMessage, chatUsage, error) {
	body, err := json.Marshal(chatRequest{Model: model, Messages: messages, Tools: tools, Stream: true, Usage: map[string]bool{"include": true}})
	if err != nil {
		return chatMessage{}, chatUsage{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, n.endpoint(), bytes.NewReader(body))
	if err != nil {
		return chatMessage{}, chatUsage{}, err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("authorization", "Bearer "+n.APIKey)
	client := n.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 3 * time.Minute}
	}
	resp, err := client.Do(req)
	if err != nil {
		return chatMessage{}, chatUsage{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return chatMessage{}, chatUsage{}, fmt.Errorf("fusion gateway %s: %s", resp.Status, strings.TrimSpace(string(b)))
	}

	assistant := chatMessage{Role: "assistant"}
	toolParts := map[int]*chatToolCall{}
	var usage chatUsage
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 4096), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, ":") {
			continue
		}
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}
		var chunk streamChunk
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			continue
		}
		if chunk.Usage != nil {
			usage = *chunk.Usage
		}
		if len(chunk.Choices) == 0 {
			continue
		}
		delta := chunk.Choices[0].Delta
		if delta.ReasoningContent != "" {
			emit(protocol.RunEvent{Kind: "reasoning.delta", Text: delta.ReasoningContent})
		}
		if delta.Reasoning != "" {
			emit(protocol.RunEvent{Kind: "reasoning.delta", Text: delta.Reasoning})
		}
		if delta.Content != "" {
			assistant.Content += delta.Content
			emit(protocol.RunEvent{Kind: "text.delta", Text: delta.Content})
		}
		for _, part := range delta.ToolCalls {
			idx := part.Index
			if _, ok := toolParts[idx]; !ok {
				toolParts[idx] = &chatToolCall{Type: "function"}
			}
			tc := toolParts[idx]
			if part.ID != "" {
				tc.ID = part.ID
			}
			if part.Type != "" {
				tc.Type = part.Type
			}
			if part.Function.Name != "" {
				tc.Function.Name += part.Function.Name
			}
			tc.Function.Arguments += part.Function.Arguments
		}
	}
	if err := scanner.Err(); err != nil {
		return chatMessage{}, usage, err
	}
	if len(toolParts) > 0 {
		for i := 0; i < len(toolParts)+8; i++ {
			if tc, ok := toolParts[i]; ok && tc.Function.Name != "" {
				if tc.ID == "" {
					tc.ID = RandomID("call")
				}
				assistant.ToolCalls = append(assistant.ToolCalls, *tc)
			}
		}
	}
	return assistant, usage, nil
}

func nativeTools() []any {
	obj := func(props map[string]any, required []string) map[string]any {
		return map[string]any{"type": "object", "properties": props, "required": required}
	}
	str := func(desc string) map[string]any { return map[string]any{"type": "string", "description": desc} }
	num := func(desc string) map[string]any { return map[string]any{"type": "integer", "description": desc} }
	tool := func(name, desc string, params map[string]any) any {
		return map[string]any{"type": "function", "function": map[string]any{"name": name, "description": desc, "parameters": params}}
	}
	return []any{
		tool("web_search_exa", "Search the web with Exa neural search.", obj(map[string]any{"query": str("Search query"), "numResults": num("Number of results, 1-10")}, []string{"query"})),
		tool("crawling_exa", "Fetch a web page through Exa contents and return markdown/text.", obj(map[string]any{"url": str("URL to crawl")}, []string{"url"})),
		tool("shell_exec", "Execute a shell command inside /workspace.", obj(map[string]any{"cmd": str("Shell command"), "timeoutSeconds": num("Timeout in seconds, max 120")}, []string{"cmd"})),
		tool("fs_read", "Read a UTF-8 file inside /workspace.", obj(map[string]any{"path": str("Workspace-relative path")}, []string{"path"})),
		tool("fs_write", "Write a UTF-8 file inside /workspace.", obj(map[string]any{"path": str("Workspace-relative path"), "content": str("File contents")}, []string{"path", "content"})),
		tool("cron_create", "Create an Orbit cron job.", obj(map[string]any{"name": str("Job name"), "schedule": str("Cron expression, @every duration, or @heartbeat"), "prompt": str("Prompt for each run")}, []string{"name", "schedule", "prompt"})),
		tool("spawn_subagent", "Spawn a focused child agent for independent research or analysis.", obj(map[string]any{"name": str("Short subagent name"), "task": str("Self-contained task"), "model": str("Optional model override")}, []string{"name", "task"})),
	}
}

// OpenAI-compatible tool names cannot contain dots at many providers. The LLM
// wire name therefore uses underscores while Orbit events use the protocol's
// canonical dotted names.
func canonicalToolName(wire string) string {
	switch wire {
	case "shell_exec":
		return "shell.exec"
	case "fs_read":
		return "fs.read"
	case "fs_write":
		return "fs.write"
	case "cron_create":
		return "cron.create"
	default:
		return wire
	}
}

func parseToolArgs(raw string) map[string]any {
	if strings.TrimSpace(raw) == "" {
		return map[string]any{}
	}
	var out map[string]any
	if err := json.Unmarshal([]byte(raw), &out); err == nil && out != nil {
		return out
	}
	return map[string]any{"_raw": raw}
}

func stringArg(args map[string]any, key string) string {
	v, _ := args[key].(string)
	return v
}

func intArg(args map[string]any, key string, fallback int) int {
	switch v := args[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case json.Number:
		n, _ := v.Int64()
		return int(n)
	default:
		return fallback
	}
}

func (n *Native) executeTool(ctx context.Context, req RunRequest, call chatToolCall, emit func(protocol.RunEvent)) (string, bool, int64) {
	name := canonicalToolName(call.Function.Name)
	args := parseToolArgs(call.Function.Arguments)
	callID := call.ID
	if callID == "" {
		callID = RandomID("call")
	}
	call.ID = callID
	emit(protocol.RunEvent{Kind: "tool.call", CallID: callID, Name: name, Input: args})
	start := time.Now()
	var output string
	var ok bool

	switch name {
	case "web_search_exa":
		output, ok = n.toolExaSearch(ctx, args, callID, emit)
	case "crawling_exa":
		output, ok = n.toolExaCrawl(ctx, args)
	case "shell.exec":
		output, ok = n.toolShell(ctx, req.Workspace, args)
	case "fs.read":
		output, ok = n.toolFSRead(req.Workspace, args)
	case "fs.write":
		output, ok = n.toolFSWrite(req.Workspace, args, emit)
	case "cron.create":
		output, ok = n.toolCronCreate(ctx, req, args, emit)
	case "spawn_subagent":
		output, ok = n.toolSpawnSubagent(ctx, req, args, emit)
	default:
		output, ok = "unknown tool "+name, false
	}
	ms := time.Since(start).Milliseconds()
	var out any = map[string]any{"text": output}
	if len(output) < 1200 {
		out = output
	}
	emit(protocol.RunEvent{Kind: "tool.result", CallID: callID, OK: ok, Output: out, MS: ms})
	return output, ok, ms
}

func (n *Native) exaKey() (string, bool) {
	if n.Secrets == nil {
		return "", false
	}
	return n.Secrets.Get("EXA_API_KEY")
}

type exaResult struct {
	Title         string `json:"title"`
	URL           string `json:"url"`
	Text          string `json:"text"`
	Snippet       string `json:"snippet"`
	PublishedDate string `json:"publishedDate"`
}

func (n *Native) exaPOST(ctx context.Context, path string, body any, out any) error {
	key, ok := n.exaKey()
	if !ok {
		return errors.New("EXA_API_KEY is not in the VM vault")
	}
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.exa.ai"+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("x-api-key", key)
	client := n.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		x, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("exa %s: %s", resp.Status, strings.TrimSpace(string(x)))
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func (n *Native) toolExaSearch(ctx context.Context, args map[string]any, callID string, emit func(protocol.RunEvent)) (string, bool) {
	query := stringArg(args, "query")
	if query == "" {
		return "missing query", false
	}
	num := intArg(args, "numResults", 5)
	if num < 1 {
		num = 1
	}
	if num > 10 {
		num = 10
	}
	var response struct {
		Results []exaResult `json:"results"`
	}
	err := n.exaPOST(ctx, "/search", map[string]any{"query": query, "numResults": num, "useAutoprompt": true}, &response)
	if err != nil {
		return err.Error(), false
	}
	results := make([]protocol.SearchResult, 0, len(response.Results))
	var text strings.Builder
	for i, r := range response.Results {
		snippet := r.Text
		if snippet == "" {
			snippet = r.Snippet
		}
		if len(snippet) > 400 {
			snippet = snippet[:400]
		}
		results = append(results, protocol.SearchResult{Title: r.Title, URL: r.URL, Snippet: snippet, PublishedAt: r.PublishedDate})
		fmt.Fprintf(&text, "[%d] %s\n%s\n%s\n\n", i+1, r.Title, r.URL, snippet)
	}
	emitSearch(results, query, callID, emit)
	return strings.TrimSpace(text.String()), true
}

// emitSearch is split out so tests and the Exa tool can share the exact event shape.
func emitSearch(results []protocol.SearchResult, query, callID string, emit func(protocol.RunEvent)) {
	if emit == nil {
		return
	}
	emit(protocol.RunEvent{Kind: "search.results", CallID: callID, Query: query, Results: results})
	for i, r := range results {
		emit(protocol.RunEvent{Kind: "source", URL: r.URL, Title: r.Title, Index: i + 1})
	}
}

func (n *Native) toolExaCrawl(ctx context.Context, args map[string]any) (string, bool) {
	url := stringArg(args, "url")
	if url == "" {
		return "missing url", false
	}
	var response struct {
		Results []exaResult `json:"results"`
	}
	err := n.exaPOST(ctx, "/contents", map[string]any{"urls": []string{url}, "text": map[string]any{"maxCharacters": 12000}}, &response)
	if err != nil {
		return err.Error(), false
	}
	if len(response.Results) == 0 {
		return "no content returned", false
	}
	r := response.Results[0]
	return fmt.Sprintf("%s\n%s\n\n%s", r.Title, r.URL, r.Text), true
}

func orbitStatePath(clean string) bool {
	if clean == ".orbit" {
		return true
	}
	for _, part := range strings.Split(filepath.ToSlash(clean), "/") {
		if part == ".orbit" {
			return true
		}
	}
	return false
}

func secureJoin(workspace, p string) (string, error) {
	if workspace == "" {
		workspace = "/workspace"
	}
	rootAbs, err := filepath.Abs(filepath.Clean(workspace))
	if err != nil {
		return "", err
	}
	root := rootAbs
	if resolved, err := filepath.EvalSymlinks(rootAbs); err == nil {
		root = resolved
	}
	p = strings.TrimSpace(p)
	if p == "" || p == "." || p == "/" {
		return root, nil
	}
	if strings.HasPrefix(p, "/workspace/") {
		p = strings.TrimPrefix(p, "/workspace/")
	} else if strings.HasPrefix(p, "/") {
		p = strings.TrimPrefix(p, "/")
	}
	clean := filepath.Clean(p)
	if orbitStatePath(clean) {
		return "", errors.New(".orbit state is not workspace content")
	}
	if clean == ".." || strings.HasPrefix(clean, "../") || filepath.IsAbs(clean) {
		return "", errors.New("path escapes /workspace")
	}
	full := filepath.Join(root, clean)
	if full != root && !strings.HasPrefix(full, root+string(os.PathSeparator)) {
		return "", errors.New("path escapes /workspace")
	}
	// Existing paths must not escape through symlinks. For new files, validate
	// the nearest existing parent instead.
	if resolved, err := filepath.EvalSymlinks(full); err == nil {
		if resolved != root && !strings.HasPrefix(resolved, root+string(os.PathSeparator)) {
			return "", errors.New("path escapes /workspace through symlink")
		}
		if rel, relErr := filepath.Rel(root, resolved); relErr == nil && orbitStatePath(rel) {
			return "", errors.New(".orbit state is not workspace content")
		}
	} else {
		parent := filepath.Dir(full)
		for {
			if resolvedParent, parentErr := filepath.EvalSymlinks(parent); parentErr == nil {
				if resolvedParent != root && !strings.HasPrefix(resolvedParent, root+string(os.PathSeparator)) {
					return "", errors.New("path escapes /workspace through symlink")
				}
				if rel, relErr := filepath.Rel(root, resolvedParent); relErr == nil && orbitStatePath(rel) {
					return "", errors.New(".orbit state is not workspace content")
				}
				break
			}
			next := filepath.Dir(parent)
			if next == parent || !strings.HasPrefix(parent, root) {
				break
			}
			parent = next
		}
	}
	return full, nil
}

type cappedBuffer struct {
	buf strings.Builder
	max int
	n   int64
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	b.n += int64(len(p))
	remaining := b.max - b.buf.Len()
	if remaining > 0 {
		if len(p) <= remaining {
			b.buf.Write(p)
		} else {
			b.buf.Write(p[:remaining])
		}
	}
	return len(p), nil
}

func (b *cappedBuffer) String() string {
	s := b.buf.String()
	if b.n > int64(b.max) {
		s += "\n… output truncated"
	}
	return s
}

func (n *Native) toolShell(ctx context.Context, workspace string, args map[string]any) (string, bool) {
	cmdline := stringArg(args, "cmd")
	if cmdline == "" {
		return "missing cmd", false
	}
	timeout := intArg(args, "timeoutSeconds", 30)
	if timeout <= 0 {
		timeout = 30
	}
	if timeout > 120 {
		timeout = 120
	}
	cctx, cancel := context.WithTimeout(ctx, time.Duration(timeout)*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "/bin/sh", "-c", cmdline)
	cmd.Env = SanitizedChildEnv()
	if workspace != "" {
		cmd.Dir = workspace
	}
	stdout := cappedBuffer{max: 64 * 1024}
	stderr := cappedBuffer{max: 32 * 1024}
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	code := 0
	if err != nil {
		code = 1
	}
	if cctx.Err() == context.DeadlineExceeded {
		err = errors.New("command timed out")
	}
	b, _ := json.Marshal(map[string]any{"stdout": stdout.String(), "stderr": stderr.String(), "code": code})
	if err != nil {
		return string(b) + "\nerror: " + err.Error(), false
	}
	return string(b), true
}

func (n *Native) toolFSRead(workspace string, args map[string]any) (string, bool) {
	path, err := secureJoin(workspace, stringArg(args, "path"))
	if err != nil {
		return err.Error(), false
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return err.Error(), false
	}
	if len(b) > 512*1024 {
		return "file exceeds 512 KiB tool limit", false
	}
	if !utf8.Valid(b) {
		return "file is not valid UTF-8", false
	}
	return string(b), true
}

func (n *Native) toolFSWrite(workspace string, args map[string]any, emit func(protocol.RunEvent)) (string, bool) {
	rel := stringArg(args, "path")
	path, err := secureJoin(workspace, rel)
	if err != nil {
		return err.Error(), false
	}
	content := stringArg(args, "content")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err.Error(), false
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		return err.Error(), false
	}
	root, _ := secureJoin(workspace, "")
	rel, relErr := filepath.Rel(root, path)
	display := "/workspace/" + filepath.ToSlash(rel)
	if relErr != nil {
		display = path
	}
	emit(protocol.RunEvent{Kind: "file.write", Path: display, Bytes: len(content)})
	return fmt.Sprintf("wrote %d bytes", len(content)), true
}

func (n *Native) toolCronCreate(ctx context.Context, req RunRequest, args map[string]any, emit func(protocol.RunEvent)) (string, bool) {
	if n.Crons == nil {
		return "cron engine unavailable", false
	}
	cr := CronCreateRequest{
		Name: stringArg(args, "name"), Schedule: stringArg(args, "schedule"), Prompt: stringArg(args, "prompt"), Model: req.Model,
	}
	if cr.Name == "" || cr.Schedule == "" || cr.Prompt == "" {
		return "name, schedule and prompt are required", false
	}
	id, err := n.Crons.CreateCron(ctx, cr)
	if err != nil {
		return err.Error(), false
	}
	emit(protocol.RunEvent{Kind: "cron.created", CronID: id, Schedule: cr.Schedule, Name: cr.Name})
	return "created cron " + id, true
}

func (n *Native) toolSpawnSubagent(ctx context.Context, req RunRequest, args map[string]any, emit func(protocol.RunEvent)) (string, bool) {
	name := stringArg(args, "name")
	if name == "" {
		name = "subagent"
	}
	task := stringArg(args, "task")
	if task == "" {
		return "missing task", false
	}
	model := stringArg(args, "model")
	if model == "" {
		model = req.Model
	}
	agentID := RandomID("agent")
	emit(protocol.RunEvent{Kind: "subagent.start", AgentID: agentID, Name: name, Model: model, Task: task})
	messages := []chatMessage{
		{Role: "system", Content: "You are a focused Orbit subagent. Complete only the assigned task and return a concise summary."},
		{Role: "user", Content: task},
	}
	msg, usage, err := n.streamChat(ctx, model, messages, nil, func(protocol.RunEvent) {})
	if usage.PromptTokens+usage.CompletionTokens > 0 && req.OnUsage != nil {
		req.OnUsage(protocol.Usage{InputTokens: usage.PromptTokens, OutputTokens: usage.CompletionTokens, CostUSD: usageCost(usage), BilledTo: BilledTo(model)})
	}
	if err != nil {
		emit(protocol.RunEvent{Kind: "subagent.end", AgentID: agentID, Status: "error", Summary: err.Error()})
		return err.Error(), false
	}
	summary := strings.TrimSpace(msg.Content)
	if len(summary) > 3000 {
		summary = summary[:3000] + "\n… truncated"
	}
	emit(protocol.RunEvent{Kind: "subagent.end", AgentID: agentID, Status: "ok", Summary: summary})
	return summary, true
}
