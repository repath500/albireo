package harness

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/repath500/albireo/orbitd/internal/protocol"
)

func collect() (*[]protocol.RunEvent, func(protocol.RunEvent)) {
	events := &[]protocol.RunEvent{}
	return events, func(ev protocol.RunEvent) { *events = append(*events, ev) }
}

func TestHermesJSONLineMapping(t *testing.T) {
	h := &CLIHarness{name: "hermes"}
	state := newCLIParseState()
	events, emit := collect()
	if !h.processJSONLine(`{"type":"tool_use","name":"terminal","input":{"cmd":"ls"}}`, state, emit) {
		t.Fatal("not json")
	}
	if !h.processJSONLine(`{"type":"tool_result","name":"terminal","output":"ok","duration_ms":12}`, state, emit) {
		t.Fatal("not json")
	}
	if len(*events) != 2 || (*events)[0].Kind != "tool.call" || (*events)[1].Kind != "tool.result" {
		t.Fatalf("bad events %#v", *events)
	}
	if (*events)[0].CallID != (*events)[1].CallID {
		t.Fatalf("tool ids not correlated: %#v", *events)
	}
}

func TestPiJSONLineMapping(t *testing.T) {
	h := &CLIHarness{name: "pi"}
	state := newCLIParseState()
	events, emit := collect()
	h.processJSONLine(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"hi"}}`, state, emit)
	h.processJSONLine(`{"type":"tool_execution_start","toolCallId":"t1","toolName":"bash","args":{"cmd":"ls"}}`, state, emit)
	h.processJSONLine(`{"type":"tool_execution_end","toolCallId":"t1","result":"ok","isError":false}`, state, emit)
	if len(*events) != 3 || (*events)[0].Kind != "text.delta" || (*events)[1].CallID != "t1" || (*events)[2].CallID != "t1" {
		t.Fatalf("bad events %#v", *events)
	}
}

func TestFXFinalJSONMapping(t *testing.T) {
	h := &CLIHarness{name: "fx"}
	state := newCLIParseState()
	events, emit := collect()
	h.processJSONLine(`{"final_output":"answer","usage":{"input_tokens":12,"output_tokens":3},"tool_calls":[{"name":"read_file","status":"success"}]}`, state, emit)
	if state.inputTokens != 12 || state.outputTokens != 3 {
		t.Fatalf("bad usage %#v", state)
	}
	if len(*events) != 3 || (*events)[2].Kind != "text.delta" {
		t.Fatalf("bad events %#v", *events)
	}
}

func TestCLIStopKillsProcessGroup(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "child.pid")
	script := filepath.Join(dir, "harness.sh")
	content := "#!/bin/sh\nsleep 60 &\necho $! > " + pidFile + "\nwait\n"
	if err := os.WriteFile(script, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	h := &CLIHarness{name: "test", spec: CLISpec{Binary: script}, runs: map[string]context.CancelFunc{}}
	errCh := make(chan error, 1)
	events, emit := collect()
	go func() {
		errCh <- h.Run(context.Background(), RunRequest{RunID: "run_stop", Prompt: "x", Workspace: dir}, emit)
	}()
	deadline := time.Now().Add(2 * time.Second)
	var pidBytes []byte
	for time.Now().Before(deadline) {
		pidBytes, _ = os.ReadFile(pidFile)
		if len(strings.TrimSpace(string(pidBytes))) > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if len(strings.TrimSpace(string(pidBytes))) == 0 {
		t.Fatal("child pid file was not written")
	}
	time.Sleep(20 * time.Millisecond) // let the cancellation watcher install after exec starts
	h.Stop("run_stop")
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected cancellation, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("harness did not stop")
	}
	pid := strings.TrimSpace(string(pidBytes))
	if out, err := exec.Command("kill", "-0", pid).CombinedOutput(); err == nil {
		t.Fatalf("child process %s survived process-group kill: %s", pid, out)
	}
	_ = events
}
