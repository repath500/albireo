package daemon

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/repath500/albireo/orbitd/internal/harness"
	"github.com/repath500/albireo/orbitd/internal/store"
)

type rpcResult struct {
	value any
	err   error
}

func rpcOK(v any) rpcResult      { return rpcResult{value: v} }
func rpcErr(err error) rpcResult { return rpcResult{err: err} }

func decodeParams(params json.RawMessage, out any) error {
	if len(params) == 0 || string(params) == "null" {
		return nil
	}
	return json.Unmarshal(params, out)
}

func (d *Daemon) HandleRPC(ctx context.Context, method string, params json.RawMessage) rpcResult {
	switch method {
	case "threads.list":
		return d.rpcThreadsList(ctx)
	case "threads.get":
		return d.rpcThreadsGet(ctx, params)
	case "threads.delete":
		return d.rpcThreadsDelete(ctx, params)
	case "threads.rename":
		return d.rpcThreadsRename(ctx, params)
	case "crons.list":
		return d.rpcCronsList(ctx)
	case "crons.upsert":
		return d.rpcCronsUpsert(ctx, params)
	case "crons.delete":
		return d.rpcCronsDelete(ctx, params)
	case "crons.run":
		return d.rpcCronsRun(ctx, params)
	case "skills.list":
		return d.rpcSkillsList()
	case "files.list":
		return d.rpcFilesList(params)
	case "files.read":
		return d.rpcFilesRead(params)
	case "secrets.list":
		return rpcOK(d.vault.List()) // protocol v0.1: list RPCs return bare arrays
	case "secrets.set":
		return d.rpcSecretsSet(params)
	case "secrets.delete":
		return d.rpcSecretsDelete(params)
	case "channels.list":
		return d.rpcChannelsList(ctx)
	case "channels.connect":
		return d.rpcChannelsConnect(ctx, params)
	case "settings.get":
		return d.rpcSettingsGet(ctx)
	case "settings.set":
		return d.rpcSettingsSet(ctx, params)
	case "harness.info":
		return rpcOK(d.harness.Info())
	default:
		return rpcErr(fmt.Errorf("unknown rpc method %q", method))
	}
}

func notFound(err error) error {
	if errors.Is(err, sql.ErrNoRows) || errors.Is(err, os.ErrNotExist) {
		return errors.New("not found")
	}
	return err
}

func (d *Daemon) rpcThreadsList(ctx context.Context) rpcResult {
	threads, err := d.store.ListThreads(ctx)
	if err != nil {
		return rpcErr(err)
	}
	if threads == nil {
		threads = []store.Thread{}
	}
	out := make([]map[string]any, 0, len(threads))
	for _, t := range threads {
		item := map[string]any{"id": t.ID, "title": t.Title, "createdAt": t.CreatedAt, "updatedAt": t.UpdatedAt, "running": d.threadRunning(t.ID)}
		if strings.HasPrefix(t.Title, "Cron: ") {
			item["kind"] = "cron"
		}
		out = append(out, item)
	}
	return rpcOK(out)
}

func idParam(params json.RawMessage, keys ...string) (string, error) {
	var m map[string]any
	if err := decodeParams(params, &m); err != nil {
		return "", err
	}
	for _, k := range keys {
		if s, ok := m[k].(string); ok && s != "" {
			return s, nil
		}
	}
	return "", errors.New("missing id")
}

func (d *Daemon) rpcThreadsGet(ctx context.Context, params json.RawMessage) rpcResult {
	id, err := idParam(params, "threadId", "id")
	if err != nil {
		return rpcErr(err)
	}
	thread, err := d.store.GetThread(ctx, id)
	if err != nil {
		return rpcErr(notFound(err))
	}
	recs, err := d.store.ThreadEvents(ctx, id)
	if err != nil {
		return rpcErr(err)
	}
	return rpcOK(map[string]any{"id": thread.ID, "title": thread.Title, "messages": messagesFromRecords(recs)})
}

func (d *Daemon) rpcThreadsDelete(ctx context.Context, params json.RawMessage) rpcResult {
	id, err := idParam(params, "threadId", "id")
	if err != nil {
		return rpcErr(err)
	}
	if err := d.store.DeleteThread(ctx, id); err != nil {
		return rpcErr(notFound(err))
	}
	return rpcOK(map[string]any{"ok": true})
}

func (d *Daemon) rpcThreadsRename(ctx context.Context, params json.RawMessage) rpcResult {
	var p struct {
		ThreadID string `json:"threadId"`
		ID       string `json:"id"`
		Title    string `json:"title"`
	}
	if err := decodeParams(params, &p); err != nil {
		return rpcErr(err)
	}
	if p.ThreadID == "" {
		p.ThreadID = p.ID
	}
	if p.ThreadID == "" || strings.TrimSpace(p.Title) == "" {
		return rpcErr(errors.New("threadId and title are required"))
	}
	if err := d.store.RenameThread(ctx, p.ThreadID, strings.TrimSpace(p.Title)); err != nil {
		return rpcErr(notFound(err))
	}
	return rpcOK(map[string]any{"ok": true})
}

func (d *Daemon) rpcCronsList(ctx context.Context) rpcResult {
	jobs, err := d.store.ListCrons(ctx)
	if err != nil {
		return rpcErr(err)
	}
	if jobs == nil {
		jobs = []store.CronJob{}
	}
	out := make([]map[string]any, 0, len(jobs))
	for _, j := range jobs {
		item := map[string]any{"id": j.ID, "name": j.Name, "schedule": j.Schedule, "prompt": j.Prompt, "model": j.Model, "enabled": j.Enabled, "createdAt": j.CreatedAt, "updatedAt": j.UpdatedAt}
		if j.Channel != "" {
			item["channel"] = j.Channel
		}
		if j.NextRunAt > 0 {
			item["nextRunAt"] = j.NextRunAt
		}
		if j.LastRunAt > 0 {
			// Run outcome isn't tracked per job yet; the run itself is in its thread.
			item["lastRun"] = map[string]any{"at": j.LastRunAt, "status": "ok"}
		}
		out = append(out, item)
	}
	return rpcOK(out)
}

func (d *Daemon) CreateCron(ctx context.Context, req harness.CronCreateRequest) (string, error) {
	settings, _ := d.GetSettings(ctx)
	next, err := NextRun(req.Schedule, time.Now(), settings.HeartbeatMinutes)
	if err != nil {
		return "", err
	}
	model := req.Model
	if model == "" {
		model = settings.CronModel
	}
	job := store.CronJob{
		ID: harness.RandomID("cron"), Name: req.Name, Schedule: req.Schedule, Prompt: req.Prompt,
		Model: model, Enabled: true, NextRunAt: next.UnixMilli(),
	}
	return job.ID, d.store.UpsertCron(ctx, job)
}

func (d *Daemon) rpcCronsUpsert(ctx context.Context, params json.RawMessage) rpcResult {
	var p struct {
		ID       string `json:"id"`
		Name     string `json:"name"`
		Schedule string `json:"schedule"`
		Prompt   string `json:"prompt"`
		Model    string `json:"model"`
		Channel  string `json:"channel"`
		Enabled  *bool  `json:"enabled"`
	}
	if err := decodeParams(params, &p); err != nil {
		return rpcErr(err)
	}
	p.Name, p.Schedule, p.Prompt = strings.TrimSpace(p.Name), strings.TrimSpace(p.Schedule), strings.TrimSpace(p.Prompt)
	if p.Name == "" || p.Schedule == "" || p.Prompt == "" {
		return rpcErr(errors.New("name, schedule and prompt are required"))
	}
	settings, err := d.GetSettings(ctx)
	if err != nil {
		return rpcErr(err)
	}
	next, err := NextRun(p.Schedule, time.Now(), settings.HeartbeatMinutes)
	if err != nil {
		return rpcErr(fmt.Errorf("invalid schedule: %w", err))
	}
	job := store.CronJob{ID: p.ID, Name: p.Name, Schedule: p.Schedule, Prompt: p.Prompt, Model: p.Model, Channel: p.Channel, Enabled: true}
	if job.ID == "" {
		job.ID = harness.RandomID("cron")
	}
	if old, err := d.store.GetCron(ctx, job.ID); err == nil {
		job.CreatedAt, job.LastRunAt = old.CreatedAt, old.LastRunAt
	}
	if job.Model == "" {
		job.Model = settings.CronModel
	}
	if p.Enabled != nil {
		job.Enabled = *p.Enabled
	}
	if job.Enabled {
		job.NextRunAt = next.UnixMilli()
	}
	if err := d.store.UpsertCron(ctx, job); err != nil {
		return rpcErr(err)
	}
	return rpcOK(job)
}

func (d *Daemon) rpcCronsDelete(ctx context.Context, params json.RawMessage) rpcResult {
	id, err := idParam(params, "id", "cronId")
	if err != nil {
		return rpcErr(err)
	}
	if err := d.store.DeleteCron(ctx, id); err != nil {
		return rpcErr(notFound(err))
	}
	return rpcOK(map[string]any{"ok": true})
}

func (d *Daemon) rpcCronsRun(ctx context.Context, params json.RawMessage) rpcResult {
	id, err := idParam(params, "id", "cronId")
	if err != nil {
		return rpcErr(err)
	}
	job, err := d.store.GetCron(ctx, id)
	if err != nil {
		return rpcErr(notFound(err))
	}
	go d.cron.RunJob(job)
	return rpcOK(map[string]any{"ok": true})
}

type skillInfo struct {
	Name        string `json:"name"`
	Path        string `json:"path"`
	Description string `json:"description,omitempty"`
}

func (d *Daemon) rpcSkillsList() rpcResult {
	root := filepath.Join(d.workspace, "skills")
	out := []skillInfo{}
	_ = filepath.WalkDir(root, func(path string, ent fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if ent.IsDir() || ent.Name() != "SKILL.md" {
			return nil
		}
		b, _ := os.ReadFile(path)
		desc := ""
		for _, line := range strings.Split(string(b), "\n") {
			line = strings.TrimSpace(strings.TrimPrefix(line, "#"))
			if line != "" {
				desc = line
				break
			}
		}
		rel, _ := filepath.Rel(d.workspace, path)
		out = append(out, skillInfo{Name: filepath.Base(filepath.Dir(path)), Path: "/" + filepath.ToSlash(rel), Description: desc})
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return rpcOK(out)
}

func isOrbitStatePath(clean string) bool {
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

func (d *Daemon) securePath(p string) (string, error) {
	rootAbs, err := filepath.Abs(filepath.Clean(d.workspace))
	if err != nil {
		return "", err
	}
	root := rootAbs
	if resolved, err := filepath.EvalSymlinks(rootAbs); err == nil {
		root = resolved
	}
	p = strings.TrimSpace(p)
	if p == "" || p == "/" || p == "." {
		return root, nil
	}
	if strings.HasPrefix(p, "/workspace/") {
		p = strings.TrimPrefix(p, "/workspace/")
	} else if strings.HasPrefix(p, "/") {
		p = strings.TrimPrefix(p, "/")
	}
	clean := filepath.Clean(p)
	if isOrbitStatePath(clean) {
		return "", errors.New(".orbit state is not workspace content")
	}
	if clean == ".." || strings.HasPrefix(clean, "../") || filepath.IsAbs(clean) {
		return "", errors.New("path escapes /workspace")
	}
	full := filepath.Join(root, clean)
	if full != root && !strings.HasPrefix(full, root+string(os.PathSeparator)) {
		return "", errors.New("path escapes /workspace")
	}
	if resolved, err := filepath.EvalSymlinks(full); err == nil {
		if resolved != root && !strings.HasPrefix(resolved, root+string(os.PathSeparator)) {
			return "", errors.New("path escapes /workspace through symlink")
		}
		if rel, relErr := filepath.Rel(root, resolved); relErr == nil && isOrbitStatePath(rel) {
			return "", errors.New(".orbit state is not workspace content")
		}
	} else {
		parent := filepath.Dir(full)
		for {
			if resolvedParent, parentErr := filepath.EvalSymlinks(parent); parentErr == nil {
				if resolvedParent != root && !strings.HasPrefix(resolvedParent, root+string(os.PathSeparator)) {
					return "", errors.New("path escapes /workspace through symlink")
				}
				if rel, relErr := filepath.Rel(root, resolvedParent); relErr == nil && isOrbitStatePath(rel) {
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

type fileEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	Dir     bool   `json:"dir"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"modTime"`
}

func (d *Daemon) rpcFilesList(params json.RawMessage) rpcResult {
	var p struct {
		Path string `json:"path"`
	}
	if err := decodeParams(params, &p); err != nil {
		return rpcErr(err)
	}
	full, err := d.securePath(p.Path)
	if err != nil {
		return rpcErr(err)
	}
	root, _ := d.securePath("")
	entries, err := os.ReadDir(full)
	if err != nil {
		return rpcErr(notFound(err))
	}
	out := []fileEntry{}
	for _, ent := range entries {
		if len(out) >= 500 {
			break
		}
		info, _ := ent.Info()
		rel, _ := filepath.Rel(root, filepath.Join(full, ent.Name()))
		fe := fileEntry{Name: ent.Name(), Path: "/" + filepath.ToSlash(rel), Dir: ent.IsDir()}
		if info != nil {
			fe.Size, fe.ModTime = info.Size(), info.ModTime().UnixMilli()
		}
		out = append(out, fe)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Dir != out[j].Dir {
			return out[i].Dir
		}
		return out[i].Name < out[j].Name
	})
	displayPath := p.Path
	if displayPath == "" {
		displayPath = "/"
	}
	_ = displayPath
	items := make([]map[string]any, 0, len(out))
	for _, fe := range out {
		typ := "file"
		if fe.Dir {
			typ = "dir"
		}
		items = append(items, map[string]any{"name": fe.Name, "path": fe.Path, "type": typ, "size": fe.Size, "modTime": fe.ModTime})
	}
	return rpcOK(items)
}

func (d *Daemon) rpcFilesRead(params json.RawMessage) rpcResult {
	var p struct {
		Path string `json:"path"`
	}
	if err := decodeParams(params, &p); err != nil {
		return rpcErr(err)
	}
	if p.Path == "" {
		return rpcErr(errors.New("path is required"))
	}
	full, err := d.securePath(p.Path)
	if err != nil {
		return rpcErr(err)
	}
	root, _ := d.securePath("")
	info, err := os.Stat(full)
	if err != nil {
		return rpcErr(notFound(err))
	}
	if info.IsDir() {
		return rpcErr(errors.New("path is a directory"))
	}
	if info.Size() > 1024*1024 {
		return rpcErr(errors.New("file exceeds 1 MiB read limit"))
	}
	b, err := os.ReadFile(full)
	if err != nil {
		return rpcErr(err)
	}
	rel, _ := filepath.Rel(root, full)
	res := map[string]any{"path": "/" + filepath.ToSlash(rel), "size": len(b)}
	if utf8.Valid(b) {
		res["encoding"], res["content"] = "utf8", string(b)
	} else {
		res["encoding"], res["content"] = "base64", base64.StdEncoding.EncodeToString(b)
	}
	return rpcOK(res)
}

func (d *Daemon) rpcSecretsSet(params json.RawMessage) rpcResult {
	var p struct {
		Name  string `json:"name"`
		Value string `json:"value"`
	}
	if err := decodeParams(params, &p); err != nil {
		return rpcErr(err)
	}
	if err := d.vault.Set(p.Name, p.Value); err != nil {
		return rpcErr(err)
	}
	return rpcOK(map[string]any{"ok": true})
}

func (d *Daemon) rpcSecretsDelete(params json.RawMessage) rpcResult {
	var p struct {
		Name string `json:"name"`
	}
	if err := decodeParams(params, &p); err != nil {
		return rpcErr(err)
	}
	if p.Name == "" {
		return rpcErr(errors.New("name is required"))
	}
	if err := d.vault.Delete(p.Name); err != nil {
		return rpcErr(notFound(err))
	}
	return rpcOK(map[string]any{"ok": true})
}

func (d *Daemon) rpcChannelsList(ctx context.Context) rpcResult {
	channels, err := d.store.ListChannels(ctx)
	if err != nil {
		return rpcErr(err)
	}
	if channels == nil {
		channels = []store.Channel{}
	}
	for i := range channels {
		channels[i].Config = redactChannelConfig(channels[i].Config)
	}
	// One row per known kind (web is this chat), so the UI can offer "Connect" for the rest.
	byKind := map[string]store.Channel{}
	for _, c := range channels {
		byKind[c.Kind] = c
	}
	out := []map[string]any{{"kind": "web", "connected": true, "account": "This chat"}}
	for _, k := range []string{"telegram", "slack", "discord", "whatsapp", "email"} {
		c, ok := byKind[k]
		item := map[string]any{"kind": k, "connected": ok && c.Connected}
		if ok && len(c.Config) > 0 {
			item["config"] = c.Config // already redacted: secrets are vault refs
		}
		out = append(out, item)
	}
	return rpcOK(out)
}

func (d *Daemon) rpcChannelsConnect(ctx context.Context, params json.RawMessage) rpcResult {
	var p struct {
		Kind   string          `json:"kind"`
		Config json.RawMessage `json:"config"`
		ID     string          `json:"id"`
	}
	if err := decodeParams(params, &p); err != nil {
		return rpcErr(err)
	}
	p.Kind = strings.ToLower(strings.TrimSpace(p.Kind))
	switch p.Kind {
	case "telegram", "slack", "discord", "whatsapp", "email":
	default:
		return rpcErr(errors.New("unsupported channel kind"))
	}
	if len(p.Config) == 0 {
		p.Config = json.RawMessage(`{}`)
	}
	if !json.Valid(p.Config) {
		return rpcErr(errors.New("config must be a JSON object"))
	}
	var obj map[string]any
	if err := json.Unmarshal(p.Config, &obj); err != nil || obj == nil {
		return rpcErr(errors.New("config must be a JSON object"))
	}
	id := p.ID
	if id == "" {
		id = p.Kind
	}
	protected, err := d.protectChannelConfig(id, p.Config)
	if err != nil {
		return rpcErr(err)
	}
	ch := store.Channel{ID: id, Kind: p.Kind, Config: protected, Connected: true}
	if err := d.store.UpsertChannel(ctx, ch); err != nil {
		return rpcErr(err)
	}
	return rpcOK(map[string]any{"ok": true, "channel": ch, "status": "saved; delivery uses the configured harness adapter hook"})
}

func (d *Daemon) rpcSettingsGet(ctx context.Context) rpcResult {
	settings, err := d.GetSettings(ctx)
	if err != nil {
		return rpcErr(err)
	}
	return rpcOK(settings)
}

func (d *Daemon) rpcSettingsSet(ctx context.Context, params json.RawMessage) rpcResult {
	current, err := d.GetSettings(ctx)
	if err != nil {
		return rpcErr(err)
	}
	next := decodeSettingsPatch(params, current)
	if next.DefaultModel == "" || next.CronModel == "" || next.HeartbeatMinutes <= 0 {
		return rpcErr(errors.New("invalid settings"))
	}
	if err := d.SaveSettings(ctx, next); err != nil {
		return rpcErr(err)
	}
	return rpcOK(next)
}
