// Subagent orchestration and live user control: RunControl (pause / resume / steer / promote / cancel /
// spend-cap approval), role-based model routing, and a SubagentManager that runs explorer / builder /
// verifier / reviewer children with a concurrency limit and per-subagent controls.
import type { DelegationBrief, Effort, HandoffReceipt } from "./fusion";

export type SubagentRole = "explorer" | "builder" | "verifier" | "reviewer";
export type SubagentPolicy = "auto" | "single" | "parallel";
export type SubagentStatus = "queued" | "running" | "paused" | "completed" | "failed" | "killed" | "escalated";
export type RoutingMode = "sidekick_only" | "fusion" | "lead_fresh";

export const SUBAGENT_ROLES = new Set<SubagentRole>(["explorer", "builder", "verifier", "reviewer"]);
export const SUBAGENT_POLICIES = new Set<SubagentPolicy>(["auto", "single", "parallel"]);
export const MAX_CONCURRENCY_LIMIT = 6;

export function asPolicy(v: unknown, fallback: SubagentPolicy = "auto"): SubagentPolicy {
  const s = String(v || "").toLowerCase();
  return SUBAGENT_POLICIES.has(s as SubagentPolicy) ? (s as SubagentPolicy) : fallback;
}

export function clampConcurrency(v: unknown, fallback = 3): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_CONCURRENCY_LIMIT) : fallback;
}

/* ====================================================================================
 * Run control
 * ==================================================================================== */

export type ControlAction =
  | "pause"
  | "resume"
  | "steer"
  | "promote"
  | "cancel"
  | "kill"
  | "approve_spend"
  | "set_spend_cap"
  | "set_concurrency";

export interface ControlCommand {
  action: ControlAction;
  subagentId?: string | null;
  text?: string;
  usd?: number | null;
  maxConcurrency?: number;
}

export const CONTROL_ACTIONS = new Set<ControlAction>(["pause", "resume", "steer", "promote", "cancel", "kill", "approve_spend", "set_spend_cap", "set_concurrency"]);

/** Live control surface for one agent (the session's lead loop, or one subagent). */
export class RunControl {
  paused = false;
  cancelled = false;
  pauseReason: string | null = null;
  /** Aborted by `cancel()` so in-flight LLM streams and VM execs stop immediately, not at the next step. */
  readonly abortCtrl = new AbortController();

  get signal(): AbortSignal {
    return this.abortCtrl.signal;
  }
  private steers: string[] = [];
  private promote = false;
  private waiters: Array<() => void> = [];
  /** Spend approvals granted while paused on the cap (USD to add; 0 = default step). */
  private approvals: number[] = [];

  pause(reason = "user") {
    this.paused = true;
    this.pauseReason = reason;
  }

  resume() {
    this.paused = false;
    this.pauseReason = null;
    this.wake();
  }

  cancel() {
    this.cancelled = true;
    this.paused = false;
    this.abortCtrl.abort();
    this.wake();
  }

  steer(text: string) {
    const t = String(text || "").trim();
    if (t) this.steers.push(t.slice(0, 4000));
    this.wake();
  }

  requestPromote() {
    this.promote = true;
    this.wake();
  }

  approveSpend(addUsd?: number | null) {
    this.approvals.push(typeof addUsd === "number" && addUsd > 0 ? addUsd : 0);
    this.resume();
  }

  takeSteers(): string[] {
    return this.steers.splice(0);
  }

  takePromote(): boolean {
    const p = this.promote;
    this.promote = false;
    return p;
  }

  takeApprovals(): number[] {
    return this.approvals.splice(0);
  }

  get hasPendingSteer() {
    return this.steers.length > 0;
  }

  private wake() {
    for (const w of this.waiters.splice(0)) w();
  }

  /**
   * Blocks while paused. `poll` lets a cross-isolate control queue (D1) apply commands while
   * waiting; resolves false when cancelled or when `maxWaitMs` elapses without a resume.
   */
  async waitWhilePaused(poll?: () => Promise<void>, maxWaitMs = 30 * 60_000, pollEveryMs = 1_500): Promise<boolean> {
    const until = Date.now() + maxWaitMs;
    while (this.paused && !this.cancelled) {
      if (Date.now() >= until) return false;
      await new Promise<void>((res) => {
        const t = setTimeout(res, pollEveryMs);
        this.waiters.push(() => { clearTimeout(t); res(); });
      });
      if (poll) await poll();
    }
    return !this.cancelled;
  }
}

/* ====================================================================================
 * Role routing
 * ==================================================================================== */

export interface PairRef {
  id: string;
  lead: string;
  sidekick: string;
}

export interface RoleRouting {
  mode: RoutingMode;
  /** Effective pair for the child (lead === sidekick for single-model modes). */
  pair: PairRef;
  /** Tool names the child may call. */
  tools: string[];
  /** Which context the child starts in. */
  start: "lead" | "sidekick";
  effort: Effort;
  worktree: boolean;
}

export const READ_TOOLS = ["list_files", "glob_files", "rg_search", "read_file", "git_status", "git_diff"];
export const EDIT_TOOLS = ["write_file", "edit_file", "delete_file", "multi_edit"];
export const RUN_TOOLS = ["run_command", "run_tests"];

/**
 * Role defaults: explorers run Sidekick-only (fast, cheap mapping); builders run the session's Fusion
 * pair in an isolated worktree; verifiers and reviewers get a fresh Lead context (independent of the
 * builder's transcript to avoid self-review bias). `override` swaps in a user-chosen pair or model.
 */
export function roleRouting(
  role: SubagentRole,
  pair: PairRef,
  opts: { override?: Partial<PairRef> & { model?: string }; effort?: Effort; worktree?: boolean; canRun?: boolean } = {},
): RoleRouting {
  const o = opts.override || {};
  const base: PairRef = { id: o.id || pair.id, lead: o.lead || pair.lead, sidekick: o.sidekick || pair.sidekick };
  const single = (m: string): PairRef => ({ id: base.id, lead: m, sidekick: m });
  const run = opts.canRun === false ? [] : RUN_TOOLS;
  switch (role) {
    case "explorer":
      return { mode: "sidekick_only", pair: single(o.model || base.sidekick), tools: READ_TOOLS, start: "sidekick", effort: opts.effort || "low", worktree: false };
    case "builder":
      return o.model
        ? { mode: "lead_fresh", pair: single(o.model), tools: [...READ_TOOLS, ...EDIT_TOOLS, ...run], start: "lead", effort: opts.effort || "medium", worktree: opts.worktree !== false }
        : { mode: "fusion", pair: base, tools: [...READ_TOOLS, ...EDIT_TOOLS, ...run], start: "sidekick", effort: opts.effort || "medium", worktree: opts.worktree !== false };
    case "verifier":
      return { mode: "lead_fresh", pair: single(o.model || base.lead), tools: [...READ_TOOLS, ...run], start: "lead", effort: opts.effort || "medium", worktree: false };
    case "reviewer":
    default:
      return { mode: "lead_fresh", pair: single(o.model || base.lead), tools: READ_TOOLS, start: "lead", effort: opts.effort || "medium", worktree: false };
  }
}

/* ====================================================================================
 * Subagent manager
 * ==================================================================================== */

export interface SubagentSpec {
  role: SubagentRole;
  brief: DelegationBrief;
  worktree?: boolean;
  pair?: string;
  model?: string;
  effort?: Effort;
  parentId?: string | null;
}

export interface SubagentRecord {
  id: string;
  parentId: string | null;
  role: SubagentRole;
  brief: DelegationBrief;
  status: SubagentStatus;
  routing: RoutingMode;
  pairId: string;
  lead: string;
  sidekick: string;
  effort: Effort;
  worktree: string | null;
  branch: string | null;
  startedAt: string | null;
  endedAt: string | null;
  costUsd: number;
  promptTokens: number;
  cachedTokens: number;
  steps: number;
  receipt: HandoffReceipt | null;
  merge: { ok: boolean; conflicts: string[] } | null;
  error: string | null;
}

export interface SubagentRunContext {
  record: SubagentRecord;
  routing: RoleRouting;
  control: RunControl;
}

export interface SubagentManagerOptions {
  policy: SubagentPolicy;
  maxConcurrency: number;
  pair: PairRef;
  resolvePair?: (id: string) => Promise<PairRef | null>;
  canRun?: boolean;
  /** Runs one child to completion and returns its receipt. */
  runChild: (ctx: SubagentRunContext) => Promise<HandoffReceipt>;
  onUpdate?: (rec: SubagentRecord) => void | Promise<void>;
  /** Called before a child starts when it needs a worktree. */
  createWorktree?: (name: string) => Promise<{ worktree: string; branch: string }>;
  /** Called after a builder completes in a worktree; merges back into the main tree. */
  mergeWorktree?: (worktree: string, rec: SubagentRecord) => Promise<{ ok: boolean; conflicts: string[] }>;
  /** Called when a subagent is killed or fails, to discard its worktree. */
  discardWorktree?: (worktree: string) => Promise<void>;
  now?: () => string;
}

const TERMINAL: SubagentStatus[] = ["completed", "failed", "killed", "escalated"];

export class SubagentManager {
  private records = new Map<string, SubagentRecord>();
  private controls = new Map<string, RunControl>();
  private routings = new Map<string, RoleRouting>();
  private done = new Map<string, Promise<void>>();
  private resolvers = new Map<string, () => void>();
  private queue: string[] = [];
  private running = 0;
  maxConcurrency: number;

  constructor(private readonly opts: SubagentManagerOptions) {
    this.maxConcurrency = clampConcurrency(opts.maxConcurrency);
  }

  get policy() {
    return this.opts.policy;
  }

  private now() {
    return this.opts.now ? this.opts.now() : new Date().toISOString();
  }

  list(): SubagentRecord[] {
    return [...this.records.values()];
  }

  get(id: string): SubagentRecord | undefined {
    return this.records.get(id);
  }

  control(id: string): RunControl | undefined {
    return this.controls.get(id);
  }

  setMaxConcurrency(n: number) {
    this.maxConcurrency = clampConcurrency(n, this.maxConcurrency);
    this.pump();
  }

  private async update(rec: SubagentRecord) {
    try { await this.opts.onUpdate?.({ ...rec }); } catch { /* persistence is best-effort */ }
  }

  async spawn(spec: SubagentSpec): Promise<SubagentRecord> {
    if (this.opts.policy === "single") throw new Error("Subagents are off for this session (policy: Single).");
    if (!SUBAGENT_ROLES.has(spec.role)) throw new Error(`Unknown subagent role: ${spec.role}`);
    let override: Partial<PairRef> & { model?: string } = {};
    if (spec.pair && this.opts.resolvePair) {
      const p = await this.opts.resolvePair(spec.pair);
      if (!p) throw new Error(`Unknown pair: ${spec.pair}`);
      override = p;
    }
    if (spec.model) override.model = spec.model;
    const routing = roleRouting(spec.role, this.opts.pair, { override, effort: spec.effort, worktree: spec.worktree, canRun: this.opts.canRun });
    const id = crypto.randomUUID();
    const rec: SubagentRecord = {
      id,
      parentId: spec.parentId ?? null,
      role: spec.role,
      brief: spec.brief,
      status: "queued",
      routing: routing.mode,
      pairId: routing.pair.id,
      lead: routing.pair.lead,
      sidekick: routing.pair.sidekick,
      effort: routing.effort,
      worktree: null,
      branch: null,
      startedAt: null,
      endedAt: null,
      costUsd: 0,
      promptTokens: 0,
      cachedTokens: 0,
      steps: 0,
      receipt: null,
      merge: null,
      error: null,
    };
    this.records.set(id, rec);
    this.controls.set(id, new RunControl());
    this.routings.set(id, routing);
    this.done.set(id, new Promise<void>((res) => this.resolvers.set(id, res)));
    this.queue.push(id);
    await this.update(rec);
    this.pump();
    return rec;
  }

  private pump() {
    while (this.running < this.maxConcurrency && this.queue.length) {
      const id = this.queue.shift()!;
      const rec = this.records.get(id);
      if (!rec || rec.status !== "queued") continue;
      this.running++;
      void this.start(rec).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private finish(rec: SubagentRecord) {
    rec.endedAt = rec.endedAt || this.now();
    this.resolvers.get(rec.id)?.();
  }

  private async start(rec: SubagentRecord) {
    const control = this.controls.get(rec.id)!;
    const routing = this.routings.get(rec.id)!;
    rec.status = control.paused ? "paused" : "running";
    rec.startedAt = this.now();
    try {
      if (routing.worktree && this.opts.createWorktree) {
        const wt = await this.opts.createWorktree(`sub-${rec.role}-${rec.id.slice(0, 8)}`);
        rec.worktree = wt.worktree;
        rec.branch = wt.branch;
      }
      await this.update(rec);
      const receipt = await this.opts.runChild({ record: rec, routing, control });
      rec.receipt = receipt;
      if (control.cancelled || (rec.status as SubagentStatus) === "killed") {
        rec.status = "killed";
      } else if (receipt.status === "completed") {
        if (rec.worktree && this.opts.mergeWorktree) {
          rec.merge = await this.opts.mergeWorktree(rec.worktree, rec);
          if (!rec.merge.ok) receipt.blocker = `Merge conflicts in ${rec.merge.conflicts.join(", ") || "worktree"}; branch ${rec.branch} kept for review.`;
        }
        rec.status = "completed";
      } else if (receipt.status === "escalated") {
        rec.status = "escalated";
      } else {
        rec.status = receipt.status === "cancelled" ? "killed" : "failed";
      }
    } catch (e) {
      rec.status = control.cancelled ? "killed" : "failed";
      rec.error = e instanceof Error ? e.message : String(e);
    }
    if ((rec.status === "killed" || rec.status === "failed") && rec.worktree && this.opts.discardWorktree) {
      await this.opts.discardWorktree(rec.worktree).catch(() => {});
    }
    this.finish(rec);
    await this.update(rec);
  }

  /** Records progress (cost, tokens, steps) reported by a running child. */
  async progress(id: string, delta: { costUsd?: number; promptTokens?: number; cachedTokens?: number; steps?: number }) {
    const rec = this.records.get(id);
    if (!rec) return;
    rec.costUsd += delta.costUsd || 0;
    rec.promptTokens += delta.promptTokens || 0;
    rec.cachedTokens += delta.cachedTokens || 0;
    rec.steps += delta.steps || 0;
    await this.update(rec);
  }

  async pause(id: string) {
    const rec = this.records.get(id);
    if (!rec || TERMINAL.includes(rec.status)) return false;
    this.controls.get(id)!.pause("user");
    rec.status = "paused";
    await this.update(rec);
    return true;
  }

  async resume(id: string) {
    const rec = this.records.get(id);
    if (!rec || rec.status !== "paused") return false;
    this.controls.get(id)!.resume();
    rec.status = rec.startedAt ? "running" : "queued";
    await this.update(rec);
    return true;
  }

  steer(id: string, text: string) {
    const rec = this.records.get(id);
    if (!rec || TERMINAL.includes(rec.status)) return false;
    this.controls.get(id)!.steer(text);
    return true;
  }

  promote(id: string) {
    const rec = this.records.get(id);
    if (!rec || TERMINAL.includes(rec.status)) return false;
    this.controls.get(id)!.requestPromote();
    return true;
  }

  async kill(id: string) {
    const rec = this.records.get(id);
    if (!rec || TERMINAL.includes(rec.status)) return false;
    this.controls.get(id)!.cancel();
    const wasQueued = rec.status === "queued" || !rec.startedAt;
    rec.status = "killed";
    if (wasQueued) {
      this.queue = this.queue.filter((q) => q !== id);
      this.finish(rec);
    }
    await this.update(rec);
    return true;
  }

  async killAll() {
    for (const id of this.records.keys()) await this.kill(id);
  }

  /** Waits for the given subagents (default: all) to reach a terminal state, or the timeout. */
  async wait(ids?: string[], timeoutMs = 20 * 60_000): Promise<SubagentRecord[]> {
    const list = (ids && ids.length ? ids : [...this.records.keys()]).filter((id) => this.records.has(id));
    const all = Promise.all(list.map((id) => this.done.get(id)!));
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([all, new Promise<void>((res) => { timer = setTimeout(res, timeoutMs); })]);
    if (timer) clearTimeout(timer);
    return list.map((id) => ({ ...this.records.get(id)! }));
  }

  get activeCount() {
    return [...this.records.values()].filter((r) => !TERMINAL.includes(r.status)).length;
  }
}
