package harness

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/repath500/albireo/orbitd/internal/protocol"
)

func sseLines(lines ...string) string {
	var b strings.Builder
	for _, line := range lines {
		fmt.Fprintf(&b, "data: %s\n\n", line)
	}
	b.WriteString("data: [DONE]\n\n")
	return b.String()
}

func TestNativeStreamsTextReasoningAndUsage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			t.Errorf("bad path %s", r.URL.Path)
		}
		if r.Header.Get("authorization") != "Bearer test-key" {
			t.Errorf("bad auth")
		}
		w.Header().Set("content-type", "text/event-stream")
		_, _ = io.WriteString(w, sseLines(
			`{"choices":[{"delta":{"reasoning_content":"thinking "}}]}`,
			`{"choices":[{"delta":{"content":"hello"}}]}`,
			`{"choices":[{"delta":{"content":" orbit"}}]}`,
			`{"choices":[{"delta":{}}],"usage":{"prompt_tokens":10,"completion_tokens":4}}`,
		))
	}))
	defer server.Close()

	n := NewNative(server.URL, "test-key", t.TempDir(), nil, nil)
	var events []protocol.RunEvent
	var usage protocol.Usage
	err := n.Run(context.Background(), RunRequest{RunID: "run_test", Prompt: "hi", Model: "mira", OnUsage: func(u protocol.Usage) { usage = u }}, func(ev protocol.RunEvent) { events = append(events, ev) })
	if err != nil {
		t.Fatal(err)
	}
	if usage.InputTokens != 10 || usage.OutputTokens != 4 || usage.BilledTo != "mira" {
		t.Fatalf("bad usage %#v", usage)
	}
	var reasoning, text string
	for _, ev := range events {
		if ev.Kind == "reasoning.delta" {
			reasoning += ev.Text
		}
		if ev.Kind == "text.delta" {
			text += ev.Text
		}
	}
	if reasoning != "thinking " || text != "hello orbit" {
		t.Fatalf("bad events reasoning=%q text=%q", reasoning, text)
	}
}

func TestNativeExecutesShellToolAndContinues(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/event-stream")
		call := calls.Add(1)
		if call == 1 {
			_, _ = io.WriteString(w, sseLines(
				`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"shell_exec","arguments":"{\"cmd\":\"printf tool-out\",\"timeoutSeconds\":2}"}}]}}]}`,
			))
			return
		}
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), "tool-out") {
			t.Errorf("second request missing tool output: %s", body)
		}
		_, _ = io.WriteString(w, sseLines(
			`{"choices":[{"delta":{"content":"done"}}]}`,
			`{"choices":[{"delta":{}}],"usage":{"prompt_tokens":20,"completion_tokens":5}}`,
		))
	}))
	defer server.Close()

	n := NewNative(server.URL, "test-key", t.TempDir(), nil, nil)
	var events []protocol.RunEvent
	err := n.Run(context.Background(), RunRequest{RunID: "run_tools", Prompt: "use shell", Model: "mira"}, func(ev protocol.RunEvent) { events = append(events, ev) })
	if err != nil {
		t.Fatal(err)
	}
	var sawCall, sawResult, sawText bool
	for _, ev := range events {
		if ev.Kind == "tool.call" && ev.Name == "shell.exec" {
			sawCall = true
		}
		if ev.Kind == "tool.result" && ev.OK {
			sawResult = true
		}
		if ev.Kind == "text.delta" && ev.Text == "done" {
			sawText = true
		}
	}
	if !sawCall || !sawResult || !sawText {
		t.Fatalf("missing events call=%v result=%v text=%v events=%#v", sawCall, sawResult, sawText, events)
	}
}

func TestSecureJoinRejectsEscape(t *testing.T) {
	root := t.TempDir()
	if _, err := secureJoin(root, "../x"); err == nil {
		t.Fatal("expected escape rejection")
	}
	p, err := secureJoin(root, "/workspace/a/b.txt")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(p, "a/b.txt") {
		t.Fatalf("bad path %s", p)
	}
}
