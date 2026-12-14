package daemon

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/repath500/albireo/orbitd/internal/harness"
	"github.com/repath500/albireo/orbitd/internal/protocol"
	"github.com/repath500/albireo/orbitd/internal/store"
	"github.com/repath500/albireo/orbitd/internal/vault"
)

func newTestDaemon(t *testing.T) *Daemon {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, ".orbit", "orbit.db"))
	if err != nil {
		t.Fatal(err)
	}
	v, err := vault.Open(filepath.Join(dir, ".orbit"))
	if err != nil {
		t.Fatal(err)
	}
	d, err := New(Config{Workspace: dir, Store: st, Vault: v, Harness: &harness.FakeHarness{Delay: time.Millisecond}, Logger: log.New(io.Discard, "", 0)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close(); st.Close() })
	return d
}

func callRPC(t *testing.T, d *Daemon, method string, params string) rpcResult {
	t.Helper()
	var raw json.RawMessage
	if params != "" {
		raw = json.RawMessage(params)
	}
	return d.HandleRPC(context.Background(), method, raw)
}

type captureDeliverer struct{ text string }

func (c *captureDeliverer) Deliver(_ context.Context, _ string, _ string, text string) error {
	c.text = text
	return nil
}

func TestSettingsRPC(t *testing.T) {
	d := newTestDaemon(t)
	res := callRPC(t, d, "settings.get", "")
	if res.err != nil {
		t.Fatal(res.err)
	}
	s := res.value.(Settings)
	if s.DefaultModel != "mira" || s.HeartbeatMinutes != 30 {
		t.Fatalf("bad defaults %#v", s)
	}
	res = callRPC(t, d, "settings.set", `{"defaultModel":"vega","heartbeatMinutes":45}`)
	if res.err != nil {
		t.Fatal(res.err)
	}
	s = res.value.(Settings)
	if s.DefaultModel != "vega" || s.CronModel != "mira" || s.HeartbeatMinutes != 45 {
		t.Fatalf("bad settings %#v", s)
	}
}

func TestSecretsRPCReturnsMetadataOnly(t *testing.T) {
	d := newTestDaemon(t)
	if res := callRPC(t, d, "secrets.set", `{"name":"EXA_API_KEY","value":"secret-abcdef"}`); res.err != nil {
		t.Fatal(res.err)
	}
	res := callRPC(t, d, "secrets.list", "")
	if res.err != nil {
		t.Fatal(res.err)
	}
	b, _ := json.Marshal(res.value)
	if strings.Contains(string(b), "secret-abcdef") {
		t.Fatalf("secret leaked: %s", b)
	}
	if !strings.Contains(string(b), "cdef") {
		t.Fatalf("missing last4: %s", b)
	}
}

func TestFilesRPCIsSandboxed(t *testing.T) {
	d := newTestDaemon(t)
	if err := os.MkdirAll(filepath.Join(d.Workspace(), "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d.Workspace(), "notes", "hello.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	res := callRPC(t, d, "files.list", `{"path":"/notes"}`)
	if res.err != nil {
		t.Fatal(res.err)
	}
	res = callRPC(t, d, "files.read", `{"path":"/notes/hello.txt"}`)
	if res.err != nil {
		t.Fatal(res.err)
	}
	if res.value.(map[string]any)["content"] != "hello" {
		t.Fatalf("bad read %#v", res.value)
	}
	if res := callRPC(t, d, "files.read", `{"path":"../orbitd"}`); res.err == nil {
		t.Fatal("expected sandbox escape rejection")
	}
	if err := os.MkdirAll(filepath.Join(d.Workspace(), ".orbit"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d.Workspace(), ".orbit", "vault.key"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if res := callRPC(t, d, "files.read", `{"path":"/.orbit/vault.key"}`); res.err == nil {
		t.Fatal("expected .orbit state rejection")
	}
	if res := callRPC(t, d, "files.list", `{"path":"/.orbit"}`); res.err == nil {
		t.Fatal("expected .orbit list rejection")
	}
	if err := os.Symlink(filepath.Join(d.Workspace(), ".orbit"), filepath.Join(d.Workspace(), "state-link")); err != nil {
		t.Fatal(err)
	}
	if res := callRPC(t, d, "files.read", `{"path":"/state-link/vault.key"}`); res.err == nil {
		t.Fatal("expected .orbit symlink rejection")
	}
}

func TestCronsRPCValidationAndRoundTrip(t *testing.T) {
	d := newTestDaemon(t)
	if res := callRPC(t, d, "crons.upsert", `{"name":"bad","schedule":"no","prompt":"x"}`); res.err == nil {
		t.Fatal("expected schedule error")
	}
	res := callRPC(t, d, "crons.upsert", `{"name":"morning","schedule":"0 9 * * *","prompt":"brief me","model":"mira"}`)
	if res.err != nil {
		t.Fatal(res.err)
	}
	job := res.value.(store.CronJob)
	if job.ID == "" || job.NextRunAt == 0 || job.Model != "mira" {
		t.Fatalf("bad job %#v", job)
	}
	res = callRPC(t, d, "crons.list", "")
	if res.err != nil {
		t.Fatal(res.err)
	}
	jobs := res.value.([]map[string]any)
	if len(jobs) != 1 || jobs[0]["id"] != job.ID {
		t.Fatalf("bad jobs %#v", jobs)
	}
	if res := callRPC(t, d, "crons.delete", `{"id":"`+job.ID+`"}`); res.err != nil {
		t.Fatal(res.err)
	}
}

func TestCronRunJobRecordsThreadRun(t *testing.T) {
	d := newTestDaemon(t)
	id, err := d.CreateCron(context.Background(), harness.CronCreateRequest{Name: "test", Schedule: "@every 15m", Prompt: "hello cron", Model: "mira"})
	if err != nil {
		t.Fatal(err)
	}
	job, err := d.Store().GetCron(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	runID := d.cron.RunJob(job)
	if runID == "" {
		t.Fatal("empty run id")
	}
	threads, err := d.Store().ListThreads(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(threads) != 1 || threads[0].Title != "Cron: test" {
		t.Fatalf("bad threads %#v", threads)
	}
	events, err := d.Store().ThreadEvents(context.Background(), threads[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	var sawTrigger, sawEnd bool
	for _, ev := range events {
		if ev.Type == "cron.trigger" {
			sawTrigger = true
		}
		if ev.Type == "run.end" {
			sawEnd = true
		}
	}
	if !sawTrigger || !sawEnd {
		t.Fatalf("missing cron events trigger=%v end=%v events=%#v", sawTrigger, sawEnd, events)
	}
	// threads.list tags it as a cron thread; threads.get marks the prompt via:"cron".
	list := callRPC(t, d, "threads.list", "").value.([]map[string]any)
	if len(list) != 1 || list[0]["kind"] != "cron" {
		t.Fatalf("cron thread not tagged %#v", list)
	}
	msgs := messagesFromRecords(events)
	if len(msgs) < 2 || msgs[0]["role"] != "user" || msgs[0]["via"] != "cron" || msgs[1]["role"] != "assistant" {
		t.Fatalf("bad cron messages %#v", msgs)
	}
	var start protocol.Frame
	for _, ev := range events {
		if ev.Type == protocol.FrameRunStart {
			_ = json.Unmarshal(ev.Payload, &start)
		}
	}
	if start.Via != "cron" || start.UserText != "hello cron" {
		t.Fatalf("run.start missing via/userText %#v", start)
	}

	job.Channel = "telegram"
	del := &captureDeliverer{}
	d.cron.SetDeliverer(del)
	d.cron.RunJob(job)
	if !strings.Contains(del.text, "Fake Orbit is online.") {
		t.Fatalf("cron delivered %q instead of assistant reply", del.text)
	}
	if strings.Contains(del.text, "hello cron") && !strings.Contains(del.text, "Fake Orbit") {
		t.Fatalf("cron delivered prompt instead of reply: %q", del.text)
	}
}

func TestListRPCsReturnBareArrays(t *testing.T) {
	d := newTestDaemon(t)
	if err := os.MkdirAll(filepath.Join(d.Workspace(), "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, m := range []string{"threads.list", "crons.list", "skills.list", "secrets.list", "channels.list"} {
		b, _ := json.Marshal(callRPC(t, d, m, "").value)
		if len(b) == 0 || b[0] != '[' {
			t.Fatalf("%s must return a JSON array, got %s", m, b)
		}
	}
	b, _ := json.Marshal(callRPC(t, d, "files.list", `{"path":"/"}`).value)
	if !strings.Contains(string(b), `"type":"dir"`) {
		t.Fatalf("files.list items need type dir|file: %s", b)
	}
}

func TestChannelSecretsMoveToVaultAndListRedacts(t *testing.T) {
	d := newTestDaemon(t)
	res := callRPC(t, d, "channels.connect", `{"kind":"telegram","config":{"botToken":"telegram-secret-1234","chat":"@ops"}}`)
	if res.err != nil {
		t.Fatal(res.err)
	}
	if _, ok := d.Vault().Get("CHANNEL_telegram_botToken"); !ok {
		t.Fatal("token missing from vault")
	}
	res = callRPC(t, d, "channels.list", "")
	if res.err != nil {
		t.Fatal(res.err)
	}
	b, _ := json.Marshal(res.value)
	if strings.Contains(string(b), "telegram-secret-1234") {
		t.Fatalf("channel secret leaked: %s", b)
	}
	if !strings.Contains(string(b), "secretRef") || !strings.Contains(string(b), "@ops") {
		t.Fatalf("bad channel config: %s", b)
	}
}
