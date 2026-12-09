package daemon

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/repath500/albireo/orbitd/internal/protocol"
)

func readFrame(t *testing.T, ctx context.Context, c *websocket.Conn) protocol.Frame {
	t.Helper()
	typ, b, err := c.Read(ctx)
	if err != nil {
		t.Fatalf("read websocket: %v", err)
	}
	if typ != websocket.MessageText {
		t.Fatalf("unexpected message type %v", typ)
	}
	f, err := protocol.DecodeFrame(b)
	if err != nil {
		t.Fatalf("decode frame: %v", err)
	}
	return f
}

func writeFrame(t *testing.T, ctx context.Context, c *websocket.Conn, f protocol.Frame) {
	t.Helper()
	b, err := protocol.EncodeFrame(f)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx, websocket.MessageText, b); err != nil {
		t.Fatalf("write websocket: %v", err)
	}
}

func TestDevFakeLLMEndToEnd(t *testing.T) {
	d := newTestDaemon(t)
	srv, err := ListenDev(d, "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close(context.Background())

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws://"+srv.Addr+"/api/orbit/tunnel", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(websocket.StatusNormalClosure, "test done")

	first := readFrame(t, ctx, c)
	if first.Type != protocol.FrameVMStatus || !first.Connected {
		t.Fatalf("expected vm.status, got %#v", first)
	}

	writeFrame(t, ctx, c, protocol.Frame{ID: "rpc1", Type: protocol.FrameRPC, Method: "settings.get"})
	rpc := readFrame(t, ctx, c)
	if rpc.Type != protocol.FrameRPCResult || rpc.ID != "rpc1" || !rpc.OK {
		t.Fatalf("bad rpc result %#v", rpc)
	}

	writeFrame(t, ctx, c, protocol.Frame{Type: protocol.FrameChatSend, Text: "hello orbit", Model: "mira"})
	var threadID, runID string
	var sawSearch, sawSource, sawText bool
	for {
		f := readFrame(t, ctx, c)
		switch f.Type {
		case protocol.FrameRunStart:
			threadID, runID = f.ThreadID, f.RunID
		case protocol.FrameRunEvent:
			if f.Event == nil {
				t.Fatal("run.event missing event")
			}
			switch f.Event.Kind {
			case "search.results":
				sawSearch = true
			case "source":
				sawSource = true
			case "text.delta":
				sawText = true
			}
		case protocol.FrameRunEnd:
			if f.Status != "done" {
				t.Fatalf("run failed: %#v", f)
			}
			if f.Usage == nil || f.Usage.BilledTo != "mira" {
				t.Fatalf("bad usage %#v", f.Usage)
			}
			goto done
		}
	}
done:
	if threadID == "" || runID == "" {
		t.Fatal("missing thread/run ids")
	}
	if !sawSearch || !sawSource || !sawText {
		t.Fatalf("missing events search=%v source=%v text=%v", sawSearch, sawSource, sawText)
	}

	params, _ := json.Marshal(map[string]string{"threadId": threadID})
	writeFrame(t, ctx, c, protocol.Frame{ID: "rpc2", Type: protocol.FrameRPC, Method: "threads.get", Params: params})
	res := readFrame(t, ctx, c)
	if !res.OK {
		t.Fatalf("threads.get failed: %#v", res)
	}
	var body struct {
		ID       string `json:"id"`
		Messages []struct {
			Role   string            `json:"role"`
			Text   string            `json:"text"`
			Events []json.RawMessage `json:"events"`
			End    *struct {
				Status string `json:"status"`
			} `json:"end"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(res.Result, &body); err != nil {
		t.Fatal(err)
	}
	if body.ID != threadID {
		t.Fatalf("wrong thread %q", body.ID)
	}
	var sawUser, sawEnd bool
	for _, m := range body.Messages {
		if m.Role == "user" && m.Text != "" {
			sawUser = true
		}
		if m.Role == "assistant" && m.End != nil && len(m.Events) > 0 {
			sawEnd = true
		}
	}
	if !sawUser || !sawEnd {
		t.Fatalf("stored log incomplete user=%v end=%v messages=%#v", sawUser, sawEnd, body.Messages)
	}
	history := d.threadHistory(threadID)
	if len(history) != 2 || history[0].Role != "user" || history[1].Role != "assistant" {
		t.Fatalf("bad reconstructed history %#v", history)
	}
}
