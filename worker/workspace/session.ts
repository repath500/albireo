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

const NDJSON = { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export interface SessionHost {
  waitUntil(p: Promise<unknown>): void;
  /** Keeps the object alive while a run is in flight (DO alarms). */
  keepAlive?(on: boolean): Promise<void> | void;
}

export class WorkspaceSessionCore {
  private live: { runId: string; session: LiveSession | null; pending: ControlCommand[]; abort: AbortController } | null = null;
  private subs = new Set<WritableStreamDefaultWriter<Uint8Array>>();
  private enc = new TextEncoder();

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
      const live: { runId: string; session: LiveSession | null; pending: ControlCommand[]; abort: AbortController } = { runId: "", session: null, pending: [], abort };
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
        pollQueue: false,
        onSession: (s, runId) => {
          live.session = s;
          live.runId = runId;
          for (const c of live.pending.splice(0)) void s.apply(c);
        },
      })
        .then((out) => this.append({ type: "done", ok: !out.error, message: out.error, ...out.payload }))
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
    const seq = this.log.append(ev);
    const line = this.enc.encode(JSON.stringify({ ...ev, seq }) + "\n");
    for (const w of this.subs) {
      w.write(line).catch(() => this.subs.delete(w));
    }
  }

  private closeSubs() {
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
