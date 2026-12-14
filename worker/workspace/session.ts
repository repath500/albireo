// Durable session coordinator core (runtime-agnostic, unit-tested). The WorkspaceSession Durable Object
// wraps it: one instance per Workspace task runs the agent loop outside the browser request, keeps an
// event log (SQLite) for replay, lets any tab reattach mid-run, and applies live control commands.
import { parseControl, runTask, type LiveSession, type RunParams, type WorkspaceEnv } from "./runtime";
import type { ControlCommand } from "./subagents";

export interface EventLog {
  append(ev: Record<string, unknown>): number;
  after(seq: number, limit?: number): Array<{ seq: number; ev: Record<string, unknown> }>;
  clear(): void;
  last(): number;
}

export const MAX_LOG_EVENTS = 20_000;

export function memoryEventLog(): EventLog {
  let rows: Array<{ seq: number; ev: Record<string, unknown> }> = [];
  let seq = 0;
  return {
    append(ev) {
      rows.push({ seq: ++seq, ev });
      if (rows.length > MAX_LOG_EVENTS) rows = rows.slice(-MAX_LOG_EVENTS);
      return seq;
    },
    after(n, limit = MAX_LOG_EVENTS) {
      return rows.filter((r) => r.seq > n).slice(0, limit);
    },
    clear() {
      rows = [];
    },
    last() {
      return seq;
    },
  };
}

interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[]; one?(): unknown };
}

export function sqlEventLog(sql: SqlLike): EventLog {
  sql.exec(`CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL)`);
  return {
    append(ev) {
      sql.exec(`INSERT INTO events (json) VALUES (?)`, JSON.stringify(ev));
      const row = sql.exec(`SELECT last_insert_rowid() AS seq`).toArray()[0] as { seq: number };
      const seq = Number(row?.seq || 0);
      if (seq % 500 === 0) sql.exec(`DELETE FROM events WHERE seq <= ?`, seq - MAX_LOG_EVENTS);
      return seq;
    },
    after(n, limit = MAX_LOG_EVENTS) {
      return (sql.exec(`SELECT seq, json FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`, n, limit).toArray() as Array<{ seq: number; json: string }>).map((r) => ({
        seq: Number(r.seq),
        ev: JSON.parse(r.json) as Record<string, unknown>,
      }));
    },
    clear() {
      sql.exec(`DELETE FROM events`);
    },
    last() {
      const row = sql.exec(`SELECT COALESCE(MAX(seq), 0) AS seq FROM events`).toArray()[0] as { seq: number };
      return Number(row?.seq || 0);
    },
  };
}

/** Streaming text/reasoning deltas are coalesced over this window before hitting the log/subscribers. */
export const DELTA_COALESCE_MS = 50;

/**
 * Strips bulky payloads from a `done` event before it is persisted to the DO SQLite log (2MB row cap):
 * full file contents and transcripts are replaced by counts + changed paths; the client refetches the
 * task on `done`. Small fields (task, stats, runtime, status) pass through untouched.
 */
export function slimDonePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...payload };
  if (Array.isArray(payload.files)) {
    out.changedPaths = (payload.files as Array<{ path?: unknown }>).map((f) => String(f?.path ?? "")).filter(Boolean);
    out.fileCount = payload.files.length;
    delete out.files;
  }
  if (Array.isArray(payload.messages)) {
    out.messageCount = payload.messages.length;
    delete out.messages;
  }
  if (Array.isArray(payload.subagents)) {
    out.subagentCount = payload.subagents.length;
    delete out.subagents;
  }
  return out;
}

const NDJSON = { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export interface SessionHost {
  waitUntil(p: Promise<unknown>): void;
  /** Keeps the object alive while a run is in flight (DO alarms). */
  keepAlive?(on: boolean): Promise<void> | void;
}

interface LiveRun {
  runId: string;
  taskId: string;
  session: LiveSession | null;
  pending: ControlCommand[];
  abort: AbortController;
}

export class WorkspaceSessionCore {
  private live: LiveRun | null = null;
  private subs = new Set<WritableStreamDefaultWriter<Uint8Array>>();
  private enc = new TextEncoder();
  /** Coalescing buffers for streaming deltas, keyed by (kind, step, role, subagent). */
  private pendingDeltas = new Map<string, { ev: Record<string, unknown>; text: string }>();
  private deltaTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly env: WorkspaceEnv,
    private readonly log: EventLog,
    private readonly host: SessionHost,
    private readonly run: (env: WorkspaceEnv, p: RunParams) => ReturnType<typeof runTask> = runTask,
  ) {}

  get isLive() {
    return Boolean(this.live);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "");
    if (path.endsWith("/start") && req.method === "POST") {
      if (this.live) return json({ error: "busy", message: "A run is already in progress for this session. Reattach or stop it first." }, 409);
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      this.log.clear();
      const abort = new AbortController();
      const live: LiveRun = { runId: "", taskId: String(body.taskId || ""), session: null, pending: [], abort };
      this.live = live;
      await this.host.keepAlive?.(true);
      const p = this.run(this.env, {
        taskId: String(body.taskId || ""),
        userId: String(body.userId || ""),
        prompt: String(body.prompt || ""),
        pair: typeof body.pair === "string" ? body.pair : undefined,
        effort: typeof body.effort === "string" ? body.effort : undefined,
        webSearch: typeof body.webSearch === "string" ? body.webSearch : undefined,
        emit: (ev) => this.append(ev),
        waitUntil: (x) => this.host.waitUntil(x),
        signal: abort.signal,
        prep: body.prep && typeof body.prep === "object" ? (body.prep as RunParams["prep"]) : undefined,
        pollQueue: false,
        onSession: (s, runId) => {
          live.session = s;
          live.runId = runId;
          for (const c of live.pending.splice(0)) void s.apply(c);
        },
      })
        .then((out) => this.append({ type: "done", ok: !out.error, message: out.error, ...slimDonePayload(out.payload) }))
        .catch((e) => this.append({ type: "done", ok: false, message: e instanceof Error ? e.message : "Agent run failed." }))
        .finally(async () => {
          if (this.live === live) this.live = null;
          this.closeSubs();
          await this.host.keepAlive?.(false);
        });
      this.host.waitUntil(p);
      return this.subscribe(0);
    }
    if (path.endsWith("/events") && req.method === "GET") {
      const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
      return this.subscribe(after);
    }
    if (path.endsWith("/control") && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      const cmd = parseControl(body);
      if (!cmd) return json({ error: "bad_action" }, 400);
      if (!this.live) return json({ ok: false, live: false });
      if (!this.live.session) {
        this.live.pending.push(cmd);
        return json({ ok: true, live: true, queued: true });
      }
      const ok = await this.live.session.apply(cmd);
      if ((cmd.action === "cancel" || cmd.action === "kill") && !cmd.subagentId) this.live.abort.abort();
      return json({ ok, live: true });
    }
    if (path.endsWith("/status")) {
      return json({ live: Boolean(this.live), runId: this.live?.runId || null, lastSeq: this.log.last() });
    }
    return json({ error: "not_found" }, 404);
  }

  append(ev: Record<string, unknown>) {
    // Tag every event with its task so clients can drop events from a session they switched away from.
    const stamped = this.live?.taskId && !ev.taskId ? { ...ev, taskId: this.live.taskId } : ev;
    if (stamped.type === "delta" && stamped.kind !== "tool") {
      this.bufferDelta(stamped);
      return;
    }
    // Any other event (incl. tool deltas and done) must not overtake buffered text/reasoning.
    this.flushDeltas();
    this.writeEvent(stamped);
  }

  /** Buffers a text/reasoning delta; flushed ~50ms later (or before the next non-delta event). */
  private bufferDelta(ev: Record<string, unknown>) {
    const key = `${String(ev.kind)}|${String(ev.step ?? "")}|${String(ev.role ?? "")}|${String(ev.subagentId ?? "")}`;
    const existing = this.pendingDeltas.get(key);
    if (existing) existing.text += String(ev.text || "");
    else this.pendingDeltas.set(key, { ev, text: String(ev.text || "") });
    if (!this.deltaTimer) {
      this.deltaTimer = setTimeout(() => {
        this.deltaTimer = null;
        this.flushDeltas();
      }, DELTA_COALESCE_MS);
      (this.deltaTimer as { unref?: () => void })?.unref?.();
    }
  }

  flushDeltas() {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    if (!this.pendingDeltas.size) return;
    const pending = [...this.pendingDeltas.values()];
    this.pendingDeltas.clear();
    for (const { ev, text } of pending) {
      const merged: Record<string, unknown> = { ...ev, text };
      // Reasoning deltas are for the live view only: never persisted to the replay log.
      if (merged.kind === "reasoning") this.broadcast(merged, null);
      else this.writeEvent(merged);
    }
  }

  private writeEvent(ev: Record<string, unknown>) {
    const seq = this.log.append(ev);
    this.broadcast(ev, seq);
  }

  private broadcast(ev: Record<string, unknown>, seq: number | null) {
    const line = this.enc.encode(JSON.stringify(seq === null ? ev : { ...ev, seq }) + "\n");
    for (const w of this.subs) {
      w.write(line).catch(() => this.subs.delete(w));
    }
  }

  private closeSubs() {
    this.flushDeltas();
    for (const w of this.subs) w.close().catch(() => {});
    this.subs.clear();
  }

  /** Replays the event log after `after`, then streams live events until the run ends. */
  private subscribe(after: number): Response {
    const ts = new TransformStream<Uint8Array, Uint8Array>(undefined, undefined, { highWaterMark: 1024 });
    const w = ts.writable.getWriter();
    for (const r of this.log.after(after)) {
      w.write(this.enc.encode(JSON.stringify({ ...r.ev, seq: r.seq, replay: true }) + "\n")).catch(() => {});
    }
    if (this.live) {
      w.write(this.enc.encode(JSON.stringify({ type: "attached", live: true, lastSeq: this.log.last() }) + "\n")).catch(() => {});
      this.subs.add(w);
    } else {
      w.write(this.enc.encode(JSON.stringify({ type: "attached", live: false, lastSeq: this.log.last() }) + "\n")).catch(() => {});
      w.close().catch(() => {});
    }
    return new Response(ts.readable, { headers: NDJSON });
  }
}
