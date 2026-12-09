package daemon

import (
	"encoding/json"
	"strings"

	"github.com/repath500/albireo/orbitd/internal/protocol"
	"github.com/repath500/albireo/orbitd/internal/store"
)

// threadRunning reports whether a run is in flight for the thread.
func (d *Daemon) threadRunning(threadID string) bool {
	d.mu.RLock()
	defer d.mu.RUnlock()
	for _, t := range d.runThreads {
		if t == threadID {
			return true
		}
	}
	return false
}

// messagesFromRecords turns a thread's stored frames into the threads.get shape
// (protocol v0.1): user messages, and assistant runs carrying their RunEvents.
func messagesFromRecords(recs []store.EventRecord) []map[string]any {
	msgs := []map[string]any{}
	runs := map[string]map[string]any{}
	nextVia := ""
	for _, rec := range recs {
		var f protocol.Frame
		if err := json.Unmarshal(rec.Payload, &f); err != nil {
			continue
		}
		switch f.Type {
		case "cron.trigger":
			nextVia = "cron"
		case protocol.FrameChatSend:
			if strings.TrimSpace(f.Text) == "" {
				continue
			}
			m := map[string]any{"role": "user", "text": f.Text, "at": rec.CreatedAt}
			if len(f.Attachments) > 0 {
				m["attachments"] = f.Attachments
			}
			if nextVia != "" {
				m["via"], nextVia = nextVia, ""
			}
			msgs = append(msgs, m)
		case protocol.FrameRunStart:
			m := map[string]any{"role": "assistant", "runId": f.RunID, "model": f.Model, "startedAt": f.StartedAt, "events": []*protocol.RunEvent{}}
			runs[f.RunID] = m
			msgs = append(msgs, m)
		case protocol.FrameRunEvent:
			if m := runs[f.RunID]; m != nil && f.Event != nil {
				m["events"] = append(m["events"].([]*protocol.RunEvent), f.Event)
			}
		case protocol.FrameRunEnd:
			if m := runs[f.RunID]; m != nil {
				m["end"] = map[string]any{"status": f.Status, "usage": f.Usage}
			}
		}
	}
	return msgs
}
