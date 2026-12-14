// Package daemon implements orbitd's tunnel transport, RPC server, run
// lifecycle, local persistence and cron engine.
package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
	"github.com/repath500/albireo/orbitd/internal/harness"
	"github.com/repath500/albireo/orbitd/internal/protocol"
	"github.com/repath500/albireo/orbitd/internal/store"
	"github.com/repath500/albireo/orbitd/internal/vault"
)

type Config struct {
	Workspace        string
	Store            *store.Store
	Vault            *vault.Vault
	Harness          harness.Harness
	HeartbeatMinutes int
	Logger           *log.Logger
}

type Settings struct {
	DefaultModel     string `json:"defaultModel"`
	CronModel        string `json:"cronModel"`
	HeartbeatMinutes int    `json:"heartbeatMinutes"`
	Persona          string `json:"persona"`
}

type Daemon struct {
	workspace string
	store     *store.Store
	vault     *vault.Vault
	harness   harness.Harness
	log       *log.Logger

	mu         sync.RWMutex
	conns      map[*wsConn]struct{}
	runs       map[string]context.CancelFunc
	runThreads map[string]string // runID → threadID, for threads.list "running"

	cron *CronEngine
}

type wsConn struct {
	c  *websocket.Conn
	mu sync.Mutex
}

func New(cfg Config) (*Daemon, error) {
	if cfg.Workspace == "" {
		cfg.Workspace = "/workspace"
	}
	if cfg.Store == nil || cfg.Vault == nil || cfg.Harness == nil {
		return nil, errors.New("store, vault and harness are required")
	}
	if cfg.Logger == nil {
		cfg.Logger = log.Default()
	}
	d := &Daemon{
		workspace: cfg.Workspace, store: cfg.Store, vault: cfg.Vault, harness: cfg.Harness,
		log: cfg.Logger, conns: map[*wsConn]struct{}{}, runs: map[string]context.CancelFunc{}, runThreads: map[string]string{},
	}
	if cfg.HeartbeatMinutes > 0 {
		s, _ := d.GetSettings(context.Background())
		if s.HeartbeatMinutes == 0 {
			s.HeartbeatMinutes = cfg.HeartbeatMinutes
			_ = d.SaveSettings(context.Background(), s)
		}
	}
	d.cron = NewCronEngine(d)
	return d, nil
}

func (d *Daemon) Close() {
	d.StopCron()
	d.mu.Lock()
	for c := range d.conns {
		_ = c.c.Close(websocket.StatusNormalClosure, "orbitd closing")
	}
	d.mu.Unlock()
}

func (d *Daemon) StartCron() { d.cron.Start() }
func (d *Daemon) StopCron()  { d.cron.Stop() }

func (d *Daemon) ServeConn(ctx context.Context, c *websocket.Conn) {
	wc := &wsConn{c: c}
	pingCtx, stopPing := context.WithCancel(context.Background())
	defer stopPing()
	go monitorPings(pingCtx, 20*time.Second, 5*time.Second, c.Ping, func() {
		// RunTunnelClient treats this close as a disconnect and reconnects with
		// backoff; without it a half-open NAT/relay path can look alive forever
		// while browser frames are silently dropped.
		_ = c.Close(websocket.StatusInternalError, "ping failed")
	})
	d.mu.Lock()
	d.conns[wc] = struct{}{}
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		delete(d.conns, wc)
		d.mu.Unlock()
		_ = c.Close(websocket.StatusNormalClosure, "connection closed")
	}()
	d.writeFrame(wc, d.statusFrame())
	for {
		data, err := readMessage(ctx, c)
		if err != nil {
			return
		}
		f, err := protocol.DecodeFrame(data)
		if err != nil {
			d.writeFrame(wc, protocol.NewErrorResult("", "invalid frame: "+err.Error()))
			continue
		}
		switch f.Type {
		case protocol.FrameRPC:
			result := d.HandleRPC(context.Background(), f.Method, f.Params)
			var out protocol.Frame
			if result.err != nil {
				out = protocol.NewErrorResult(f.ID, result.err.Error())
			} else {
				out, err = protocol.NewResult(f.ID, result.value)
			}
			if err != nil {
				out = protocol.NewErrorResult(f.ID, "encode result: "+err.Error())
			}
			d.writeFrame(wc, out)
		case protocol.FrameChatSend:
			go d.startChat(f)
		case protocol.FrameChatStop:
			d.StopRun(f.RunID)
		default:
			// The tunnel relay forwards browser-only and implementation-detail frames
			// too. Unknown frames are ignored rather than tearing down the socket.
		}
	}
}

func readMessage(ctx context.Context, c *websocket.Conn) ([]byte, error) {
	typ, data, err := c.Read(ctx)
	if err != nil {
		return nil, err
	}
	if typ != websocket.MessageText {
		return nil, errors.New("binary websocket messages are unsupported")
	}
	return data, nil
}

func (d *Daemon) writeFrame(wc *wsConn, f protocol.Frame) {
	b, err := protocol.EncodeFrame(f)
	if err != nil {
		return
	}
	wc.mu.Lock()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	_ = wc.c.Write(ctx, websocket.MessageText, b)
	cancel()
	wc.mu.Unlock()
}

func (d *Daemon) broadcast(f protocol.Frame) {
	d.mu.RLock()
	conns := make([]*wsConn, 0, len(d.conns))
	for c := range d.conns {
		conns = append(conns, c)
	}
	d.mu.RUnlock()
	for _, c := range conns {
		d.writeFrame(c, f)
	}
}

func (d *Daemon) statusFrame() protocol.Frame {
	cpu, ram := readStatus()
	return protocol.Frame{Type: protocol.FrameVMStatus, Connected: true, Harness: d.harness.Info().Harness, CPU: cpu, RAMMb: ram}
}

func (d *Daemon) StatusLoop(ctx context.Context) {
	t := time.NewTicker(25 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			d.broadcast(d.statusFrame())
		}
	}
}

func (d *Daemon) StopRun(runID string) {
	d.mu.RLock()
	cancel := d.runs[runID]
	d.mu.RUnlock()
	if cancel != nil {
		cancel()
	}
	d.harness.Stop(runID)
}

func titleFromPrompt(prompt string) string {
	prompt = strings.TrimSpace(strings.ReplaceAll(prompt, "\n", " "))
	if prompt == "" {
		return "Untitled thread"
	}
	r := []rune(prompt)
	if len(r) > 64 {
		return string(r[:61]) + "..."
	}
	return prompt
}

func (d *Daemon) persistFrame(threadID, runID string, f protocol.Frame) {
	b, err := protocol.EncodeFrame(f)
	if err != nil {
		return
	}
	_ = d.store.AppendEvent(context.Background(), harness.RandomID("evt"), threadID, runID, f.Type, b)
	_ = d.store.TouchThread(context.Background(), threadID)
}

func (d *Daemon) emitRunFrame(threadID, runID string, f protocol.Frame) {
	d.persistFrame(threadID, runID, f)
	d.broadcast(f)
}

func (d *Daemon) threadHistory(threadID string) []harness.ChatTurn {
	recs, err := d.store.ThreadEvents(context.Background(), threadID)
	if err != nil {
		return nil
	}
	out := make([]harness.ChatTurn, 0, len(recs)/2)
	assistant := map[string]*strings.Builder{}
	order := []string{}
	for _, rec := range recs {
		var f protocol.Frame
		if err := json.Unmarshal(rec.Payload, &f); err != nil {
			continue
		}
		switch f.Type {
		case protocol.FrameChatSend:
			if strings.TrimSpace(f.Text) != "" {
				out = append(out, harness.ChatTurn{Role: "user", Text: f.Text})
			}
		case protocol.FrameRunEvent:
			if f.Event != nil && f.Event.Kind == "text.delta" {
				if _, ok := assistant[f.RunID]; !ok {
					assistant[f.RunID] = &strings.Builder{}
					order = append(order, f.RunID)
				}
				assistant[f.RunID].WriteString(f.Event.Text)
			}
		case protocol.FrameRunEnd:
			if b := assistant[f.RunID]; b != nil && strings.TrimSpace(b.String()) != "" {
				out = append(out, harness.ChatTurn{Role: "assistant", Text: b.String()})
			}
			delete(assistant, f.RunID)
		}
	}
	// If a run crashed before run.end, keep whatever assistant text was streamed.
	for _, runID := range order {
		if b := assistant[runID]; b != nil && strings.TrimSpace(b.String()) != "" {
			out = append(out, harness.ChatTurn{Role: "assistant", Text: b.String()})
		}
	}
	const maxTurns = 40
	if len(out) > maxTurns {
		out = out[len(out)-maxTurns:]
	}
	return out
}

func (d *Daemon) startChat(in protocol.Frame) {
	text := strings.TrimSpace(in.Text)
	if text == "" || !utf8.ValidString(text) {
		return
	}
	threadID := in.ThreadID
	if threadID == "" {
		id := harness.RandomID("thread")
		if _, err := d.store.CreateThread(context.Background(), id, titleFromPrompt(text)); err != nil {
			d.log.Printf("create thread: %v", err)
			return
		}
		threadID = id
	} else if _, err := d.store.GetThread(context.Background(), threadID); err != nil {
		if _, err := d.store.CreateThread(context.Background(), threadID, titleFromPrompt(text)); err != nil {
			d.log.Printf("create thread: %v", err)
			return
		}
	}
	in.ThreadID = threadID
	history := d.threadHistory(threadID)
	d.persistFrame(threadID, "", in)
	model := in.Model
	if model == "" {
		settings, _ := d.GetSettings(context.Background())
		model = settings.DefaultModel
	}
	d.runPrompt(threadID, text, model, in.Attachments, in.Tools, history, "")
}

func (d *Daemon) runPrompt(threadID, text, model string, attachments []protocol.Attachment, tools *protocol.ToolOptions, history []harness.ChatTurn, via string) string {
	if model == "" {
		model = "mira"
	}
	runID := harness.RandomID("run")
	ctx, cancel := context.WithCancel(context.Background())
	d.mu.Lock()
	d.runs[runID] = cancel
	d.runThreads[runID] = threadID
	d.mu.Unlock()
	started := time.Now()
	startFrame := protocol.NewRunStart(runID, threadID, model, started)
	if via != "" {
		startFrame.Via, startFrame.UserText = via, text
	}
	d.emitRunFrame(threadID, runID, startFrame)

	var usageMu sync.Mutex
	usage := protocol.Usage{BilledTo: harness.BilledTo(model)}
	addUsage := func(u protocol.Usage) {
		usageMu.Lock()
		usage.InputTokens += u.InputTokens
		usage.OutputTokens += u.OutputTokens
		usage.CostUSD += u.CostUSD
		if u.BilledTo != "" {
			usage.BilledTo = u.BilledTo
		}
		usageMu.Unlock()
	}
	emit := func(ev protocol.RunEvent) {
		d.emitRunFrame(threadID, runID, protocol.NewRunEvent(runID, ev))
	}
	search, research := false, false
	if tools != nil {
		search, research = tools.Search, tools.Research
	}
	settings, _ := d.GetSettings(context.Background())
	req := harness.RunRequest{
		RunID: runID, ThreadID: threadID, Prompt: text, Model: model, Workspace: d.workspace, Persona: settings.Persona,
		Search: search, Research: research, Attachments: attachments, OnUsage: addUsage, History: history,
	}
	err := d.harness.Run(ctx, req, emit)
	d.mu.Lock()
	delete(d.runs, runID)
	delete(d.runThreads, runID)
	d.mu.Unlock()
	cancel()
	status := "done"
	if err != nil {
		status = "error"
		if errors.Is(err, context.Canceled) {
			status = "stopped"
		}
	}
	usageMu.Lock()
	finalUsage := usage
	usageMu.Unlock()
	d.emitRunFrame(threadID, runID, protocol.NewRunEnd(runID, status, finalUsage))
	return runID
}

func (d *Daemon) Harness() harness.Harness { return d.harness }
func (d *Daemon) Workspace() string        { return d.workspace }
func (d *Daemon) Store() *store.Store      { return d.store }
func (d *Daemon) Vault() *vault.Vault      { return d.vault }

func (d *Daemon) String() string { return fmt.Sprintf("orbitd(%s)", d.harness.Info().Harness) }
