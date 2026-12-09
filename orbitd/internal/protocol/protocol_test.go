package protocol

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestFrameRoundTripRPC(t *testing.T) {
	in := Frame{ID: "r1", Type: FrameRPC, Method: "settings.get", Params: json.RawMessage(`{"x":1}`)}
	b, err := EncodeFrame(in)
	if err != nil {
		t.Fatal(err)
	}
	out, err := DecodeFrame(b)
	if err != nil {
		t.Fatal(err)
	}
	if out.ID != in.ID || out.Method != in.Method || string(out.Params) != string(in.Params) {
		t.Fatalf("bad round trip: %#v", out)
	}
}

func TestRunEventOmitsIrrelevantFields(t *testing.T) {
	f := NewRunEvent("run1", RunEvent{Kind: "text.delta", Text: "hello"})
	b, err := EncodeFrame(f)
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	for _, unwanted := range []string{"stepId", "callId", "results", "cronId"} {
		if strings.Contains(s, unwanted) {
			t.Fatalf("%s leaked into %s", unwanted, s)
		}
	}
	if !strings.Contains(s, `"kind":"text.delta"`) || !strings.Contains(s, `"text":"hello"`) {
		t.Fatalf("missing fields: %s", s)
	}
}

func TestRunStartAndEndShapes(t *testing.T) {
	st := NewRunStart("run", "thread", "mira", time.Unix(1700000000, 0))
	b, _ := EncodeFrame(st)
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	if m["type"] != FrameRunStart || m["threadId"] != "thread" || m["model"] != "mira" {
		t.Fatalf("bad start: %v", m)
	}

	end := NewRunEnd("run", "done", Usage{InputTokens: 3, OutputTokens: 4, BilledTo: "mira"})
	b, _ = EncodeFrame(end)
	if !strings.Contains(string(b), `"billedTo":"mira"`) {
		t.Fatalf("bad end: %s", b)
	}
}

func TestDecodeRejectsMissingType(t *testing.T) {
	if _, err := DecodeFrame([]byte(`{"id":"x"}`)); err == nil {
		t.Fatal("expected error")
	}
}

func TestFalseBooleansRequiredByProtocolArePresent(t *testing.T) {
	b, err := EncodeFrame(protocolErrorFrame())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"ok":false`) {
		t.Fatalf("missing ok false: %s", b)
	}
	b, err = EncodeFrame(Frame{Type: FrameVMStatus, Connected: false})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"connected":false`) {
		t.Fatalf("missing connected false: %s", b)
	}
}

func protocolErrorFrame() Frame { return NewErrorResult("x", "bad") }

func TestToolResultFalseOKIsPresent(t *testing.T) {
	f := NewRunEvent("run", RunEvent{Kind: "tool.result", CallID: "c", OK: false, Output: "bad"})
	b, err := EncodeFrame(f)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"ok":false`) {
		t.Fatalf("missing tool result ok false: %s", b)
	}
}
