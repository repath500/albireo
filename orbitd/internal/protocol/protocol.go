// Package protocol defines the Orbit v0 tunnel frames and run events.
package protocol

import (
	"encoding/json"
	"errors"
	"time"
)

const (
	FrameRPC       = "rpc"
	FrameRPCResult = "rpc.result"
	FrameChatSend  = "chat.send"
	FrameChatStop  = "chat.stop"
	FrameVMStatus  = "vm.status"
	FrameRunStart  = "run.start"
	FrameRunEvent  = "run.event"
	FrameRunEnd    = "run.end"
)

type Attachment struct {
	Name    string `json:"name"`
	Mime    string `json:"mime"`
	DataURL string `json:"dataUrl"`
}

type ToolOptions struct {
	Search   bool `json:"search,omitempty"`
	Research bool `json:"research,omitempty"`
}

type Usage struct {
	InputTokens  int     `json:"inputTokens"`
	OutputTokens int     `json:"outputTokens"`
	CostUSD      float64 `json:"costUsd"`
	BilledTo     string  `json:"billedTo"`
}

type SearchResult struct {
	Title       string `json:"title"`
	URL         string `json:"url"`
	Snippet     string `json:"snippet,omitempty"`
	Favicon     string `json:"favicon,omitempty"`
	PublishedAt string `json:"publishedAt,omitempty"`
}

// RunEvent is the wire form of the protocol's discriminated union. Kind is the
// discriminator; only fields relevant to that kind are populated and emitted.
type RunEvent struct {
	Kind     string          `json:"kind"`
	Text     string          `json:"text,omitempty"`
	StepID   string          `json:"stepId,omitempty"`
	Title    string          `json:"title,omitempty"`
	ParentID string          `json:"parentId,omitempty"`
	Status   string          `json:"status,omitempty"`
	CallID   string          `json:"callId,omitempty"`
	Name     string          `json:"name,omitempty"`
	Input    any             `json:"input,omitempty"`
	OK       bool            `json:"ok,omitempty"`
	Output   any             `json:"output,omitempty"`
	MS       int64           `json:"ms,omitempty"`
	Query    string          `json:"query,omitempty"`
	Results  []SearchResult  `json:"results,omitempty"`
	URL      string          `json:"url,omitempty"`
	Index    int             `json:"index,omitempty"`
	AgentID  string          `json:"agentId,omitempty"`
	Model    string          `json:"model,omitempty"`
	Task     string          `json:"task,omitempty"`
	Summary  string          `json:"summary,omitempty"`
	Path     string          `json:"path,omitempty"`
	Bytes    int             `json:"bytes,omitempty"`
	CronID   string          `json:"cronId,omitempty"`
	Schedule string          `json:"schedule,omitempty"`
	Message  string          `json:"message,omitempty"`
	Extra    json.RawMessage `json:"-"`
}

// MarshalJSON preserves required false boolean fields for result-style events.
func (e RunEvent) MarshalJSON() ([]byte, error) {
	type wire RunEvent
	b, err := json.Marshal(wire(e))
	if err != nil {
		return nil, err
	}
	if e.Kind != "tool.result" {
		return b, nil
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	m["ok"] = e.OK
	return json.Marshal(m)
}

// Frame is a bidirectional tunnel frame. Fields are optional because the frame
// type determines which are present. Params and Result are raw so RPC handlers
// can own method-specific decoding without changing the transport framing.
type Frame struct {
	ID          string          `json:"id,omitempty"`
	Type        string          `json:"type"`
	Method      string          `json:"method,omitempty"`
	Params      json.RawMessage `json:"params,omitempty"`
	ThreadID    string          `json:"threadId,omitempty"`
	Text        string          `json:"text,omitempty"`
	Model       string          `json:"model,omitempty"`
	Attachments []Attachment    `json:"attachments,omitempty"`
	Tools       *ToolOptions    `json:"tools,omitempty"`
	RunID       string          `json:"runId,omitempty"`
	OK          bool            `json:"ok,omitempty"`
	Result      json.RawMessage `json:"result,omitempty"`
	Error       string          `json:"error,omitempty"`
	Connected   bool            `json:"connected,omitempty"`
	Harness     string          `json:"harness,omitempty"`
	CPU         float64         `json:"cpu,omitempty"`
	RAMMb       int             `json:"ramMb,omitempty"`
	Event       *RunEvent       `json:"event,omitempty"`
	Status      string          `json:"status,omitempty"`
	Usage       *Usage          `json:"usage,omitempty"`
	StartedAt   int64           `json:"startedAt,omitempty"`
	CronID      string          `json:"cronId,omitempty"`
	Name        string          `json:"name,omitempty"`
	Via         string          `json:"via,omitempty"`      // run.start: "cron" for cron-started runs
	UserText    string          `json:"userText,omitempty"` // run.start: prompt that started a cron run
}

// MarshalJSON keeps optional false-valued booleans out of ordinary frames while
// preserving the protocol-required ok:false and connected:false values in
// rpc.result and vm.status frames.
func (f Frame) MarshalJSON() ([]byte, error) {
	type wire Frame
	b, err := json.Marshal(wire(f))
	if err != nil {
		return nil, err
	}
	if f.Type != FrameRPCResult && f.Type != FrameVMStatus {
		return b, nil
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	if f.Type == FrameRPCResult {
		m["ok"] = f.OK
	}
	if f.Type == FrameVMStatus {
		m["connected"] = f.Connected
	}
	return json.Marshal(m)
}

func DecodeFrame(data []byte) (Frame, error) {
	var f Frame
	if err := json.Unmarshal(data, &f); err != nil {
		return f, err
	}
	if f.Type == "" {
		return f, errors.New("frame missing type")
	}
	return f, nil
}

func EncodeFrame(f Frame) ([]byte, error) {
	if f.Type == "" {
		return nil, errors.New("frame missing type")
	}
	return json.Marshal(f)
}

func NewResult(id string, result any) (Frame, error) {
	b, err := json.Marshal(result)
	if err != nil {
		return Frame{}, err
	}
	return Frame{ID: id, Type: FrameRPCResult, OK: true, Result: b}, nil
}

func NewErrorResult(id, message string) Frame {
	return Frame{ID: id, Type: FrameRPCResult, OK: false, Error: message}
}

func NewRunStart(runID, threadID, model string, startedAt time.Time) Frame {
	return Frame{Type: FrameRunStart, RunID: runID, ThreadID: threadID, Model: model, StartedAt: startedAt.UnixMilli()}
}

func NewRunEvent(runID string, event RunEvent) Frame {
	return Frame{Type: FrameRunEvent, RunID: runID, Event: &event}
}

func NewRunEnd(runID, status string, usage Usage) Frame {
	return Frame{Type: FrameRunEnd, RunID: runID, Status: status, Usage: &usage}
}
