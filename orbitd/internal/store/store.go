// Package store persists Orbit threads, event logs, crons, channels and settings
// in the VM-local SQLite database. Chat history never leaves the VM.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

type Thread struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	CreatedAt int64  `json:"createdAt"`
	UpdatedAt int64  `json:"updatedAt"`
}

type EventRecord struct {
	Seq       int64           `json:"seq"`
	ID        string          `json:"id"`
	ThreadID  string          `json:"threadId"`
	RunID     string          `json:"runId,omitempty"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
	CreatedAt int64           `json:"createdAt"`
}

type CronJob struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Schedule  string `json:"schedule"`
	Prompt    string `json:"prompt"`
	Model     string `json:"model"`
	Channel   string `json:"channel,omitempty"`
	Enabled   bool   `json:"enabled"`
	CreatedAt int64  `json:"createdAt"`
	UpdatedAt int64  `json:"updatedAt"`
	LastRunAt int64  `json:"lastRunAt,omitempty"`
	NextRunAt int64  `json:"nextRunAt,omitempty"`
}

type Channel struct {
	ID        string          `json:"id"`
	Kind      string          `json:"kind"`
	Config    json.RawMessage `json:"config,omitempty"`
	Connected bool            `json:"connected"`
	CreatedAt int64           `json:"createdAt"`
	UpdatedAt int64           `json:"updatedAt"`
}

type Store struct {
	db *sql.DB
}

func Open(path string) (*Store, error) {
	if path != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, err
		}
	}
	dsn := path
	if path == ":memory:" {
		dsn = "file::memory:?cache=shared"
	} else {
		dsn = fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)", filepath.ToSlash(path))
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &Store{db: db}
	if err := s.migrate(context.Background()); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate(ctx context.Context) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS threads (
			id TEXT PRIMARY KEY, title TEXT NOT NULL,
			created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS events (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			id TEXT NOT NULL, thread_id TEXT NOT NULL, run_id TEXT,
			type TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
			FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE
		)`,
		`CREATE INDEX IF NOT EXISTS events_thread_idx ON events(thread_id, seq)`,
		`CREATE TABLE IF NOT EXISTS crons (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, schedule TEXT NOT NULL,
			prompt TEXT NOT NULL, model TEXT NOT NULL, channel TEXT,
			enabled INTEGER NOT NULL DEFAULT 1,
			created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
			last_run_at INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER NOT NULL DEFAULT 0
		)`,
		`CREATE TABLE IF NOT EXISTS channels (
			id TEXT PRIMARY KEY, kind TEXT NOT NULL, config_json TEXT NOT NULL,
			connected INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS settings (
			key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
		)`,
	}
	for _, q := range stmts {
		if _, err := s.db.ExecContext(ctx, q); err != nil {
			return err
		}
	}
	return nil
}

func now() int64 { return time.Now().UnixMilli() }

func (s *Store) CreateThread(ctx context.Context, id, title string) (Thread, error) {
	t := now()
	_, err := s.db.ExecContext(ctx, `INSERT INTO threads(id,title,created_at,updated_at) VALUES(?,?,?,?)`, id, title, t, t)
	return Thread{ID: id, Title: title, CreatedAt: t, UpdatedAt: t}, err
}

func (s *Store) TouchThread(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE threads SET updated_at=? WHERE id=?`, now(), id)
	return err
}

func (s *Store) RenameThread(ctx context.Context, id, title string) error {
	res, err := s.db.ExecContext(ctx, `UPDATE threads SET title=?, updated_at=? WHERE id=?`, title, now(), id)
	if err != nil {
		return err
	}
	return oneRow(res)
}

func (s *Store) DeleteThread(ctx context.Context, id string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM events WHERE thread_id=?`, id); err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM threads WHERE id=?`, id)
	if err != nil {
		return err
	}
	return oneRow(res)
}

func (s *Store) GetThread(ctx context.Context, id string) (Thread, error) {
	var t Thread
	err := s.db.QueryRowContext(ctx, `SELECT id,title,created_at,updated_at FROM threads WHERE id=?`, id).
		Scan(&t.ID, &t.Title, &t.CreatedAt, &t.UpdatedAt)
	return t, err
}

func (s *Store) ListThreads(ctx context.Context) ([]Thread, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id,title,created_at,updated_at FROM threads ORDER BY updated_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Thread
	for rows.Next() {
		var t Thread
		if err := rows.Scan(&t.ID, &t.Title, &t.CreatedAt, &t.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) AppendEvent(ctx context.Context, id, threadID, runID, typ string, payload []byte) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO events(id,thread_id,run_id,type,payload,created_at) VALUES(?,?,?,?,?,?)`,
		id, threadID, runID, typ, string(payload), now())
	return err
}

func (s *Store) ThreadEvents(ctx context.Context, threadID string) ([]EventRecord, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT seq,id,thread_id,COALESCE(run_id,''),type,payload,created_at FROM events WHERE thread_id=? ORDER BY seq`, threadID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []EventRecord
	for rows.Next() {
		var e, payload string
		var r EventRecord
		if err := rows.Scan(&r.Seq, &e, &r.ThreadID, &r.RunID, &r.Type, &payload, &r.CreatedAt); err != nil {
			return nil, err
		}
		r.ID = e
		r.Payload = json.RawMessage(payload)
		out = append(out, r)
	}
	return out, rows.Err()
}

func oneRow(res sql.Result) error {
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func (s *Store) UpsertCron(ctx context.Context, j CronJob) error {
	t := now()
	if j.CreatedAt == 0 {
		j.CreatedAt = t
	}
	j.UpdatedAt = t
	enabled := 0
	if j.Enabled {
		enabled = 1
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO crons(id,name,schedule,prompt,model,channel,enabled,created_at,updated_at,last_run_at,next_run_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name,schedule=excluded.schedule,prompt=excluded.prompt,
		model=excluded.model,channel=excluded.channel,enabled=excluded.enabled,updated_at=excluded.updated_at,next_run_at=excluded.next_run_at`,
		j.ID, j.Name, j.Schedule, j.Prompt, j.Model, j.Channel, enabled, j.CreatedAt, j.UpdatedAt, j.LastRunAt, j.NextRunAt)
	return err
}

func scanCron(row interface{ Scan(...any) error }) (CronJob, error) {
	var j CronJob
	var enabled int
	err := row.Scan(&j.ID, &j.Name, &j.Schedule, &j.Prompt, &j.Model, &j.Channel, &enabled, &j.CreatedAt, &j.UpdatedAt, &j.LastRunAt, &j.NextRunAt)
	j.Enabled = enabled != 0
	return j, err
}

const cronCols = `id,name,schedule,prompt,model,COALESCE(channel,''),enabled,created_at,updated_at,last_run_at,next_run_at`

func (s *Store) ListCrons(ctx context.Context) ([]CronJob, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+cronCols+` FROM crons ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CronJob
	for rows.Next() {
		j, err := scanCron(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

func (s *Store) GetCron(ctx context.Context, id string) (CronJob, error) {
	return scanCron(s.db.QueryRowContext(ctx, `SELECT `+cronCols+` FROM crons WHERE id=?`, id))
}

func (s *Store) DeleteCron(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM crons WHERE id=?`, id)
	if err != nil {
		return err
	}
	return oneRow(res)
}

func (s *Store) MarkCronRun(ctx context.Context, id string, runAt, nextAt int64) error {
	_, err := s.db.ExecContext(ctx, `UPDATE crons SET last_run_at=?, next_run_at=?, updated_at=? WHERE id=?`, runAt, nextAt, now(), id)
	return err
}

func (s *Store) DueCrons(ctx context.Context, at int64) ([]CronJob, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+cronCols+` FROM crons WHERE enabled=1 AND next_run_at>0 AND next_run_at<=? ORDER BY next_run_at`, at)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CronJob
	for rows.Next() {
		j, err := scanCron(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

func (s *Store) SetSetting(ctx context.Context, key, value string) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`, key, value, now())
	return err
}

func (s *Store) Settings(ctx context.Context) (map[string]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT key,value FROM settings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		out[k] = v
	}
	return out, rows.Err()
}

func (s *Store) UpsertChannel(ctx context.Context, c Channel) error {
	t := now()
	if c.CreatedAt == 0 {
		c.CreatedAt = t
	}
	c.UpdatedAt = t
	if len(c.Config) == 0 {
		c.Config = json.RawMessage(`{}`)
	}
	connected := 0
	if c.Connected {
		connected = 1
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO channels(id,kind,config_json,connected,created_at,updated_at) VALUES(?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,config_json=excluded.config_json,connected=excluded.connected,updated_at=excluded.updated_at`,
		c.ID, c.Kind, string(c.Config), connected, c.CreatedAt, c.UpdatedAt)
	return err
}

func (s *Store) ListChannels(ctx context.Context) ([]Channel, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id,kind,config_json,connected,created_at,updated_at FROM channels ORDER BY kind,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Channel
	for rows.Next() {
		var c Channel
		var cfg string
		var conn int
		if err := rows.Scan(&c.ID, &c.Kind, &cfg, &conn, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, err
		}
		c.Config = json.RawMessage(cfg)
		c.Connected = conn != 0
		out = append(out, c)
	}
	return out, rows.Err()
}

var ErrNotFound = sql.ErrNoRows

func IsNotFound(err error) bool { return errors.Is(err, sql.ErrNoRows) }
