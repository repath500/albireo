// Workspace run wiring: credentials, sandbox selection, persistence (messages, usage, subagents, control
// queue) and one complete agent run. Shared by the WorkspaceSession Durable Object and direct mode.
import { EFFORTS } from "../catalog";
import { decryptSecret, resolvePairForUser, type GatewayEnv } from "../gateway";
import { getVmForUser } from "../orbit/db";
import { parseBaselineEnv } from "../telemetry";
import { asEffort, buildLlmRequest, callLlm, contextChars, linkAbortSignals, SpendGuard, type ChatMessage, type Dial, type FetchLike } from "./fusion";
import { PAID_PLANS, planAllowanceUsd, PLAN_ALLOWANCE_USD } from "../plans";
export { PAID_PLANS, PLAN_ALLOWANCE_USD };
import { createPullRequestHostSide, repoSlug } from "./github";
import { autoTitle, CHAT_DEFAULT_TITLE, createChatSession } from "./chat";
import { createSession, type HarnessResult, type RecordInput, type StoredMessage, type UsageReport } from "./harness";
import { asWebSearch, createSearchClient } from "./search";
import {
  createRuntime, d1FileStore, ensureRuntimeWithFallback, resolveRuntimeKind, ShellSandbox, tunnelOrbitTransport,
  type RuntimeKind, type RuntimePreference, type RuntimeSecrets, type SandboxRuntime,
} from "./sandbox";
import { asPolicy, clampConcurrency, CONTROL_ACTIONS, type ControlCommand, type SubagentRecord } from "./subagents";

export interface WorkspaceEnv extends GatewayEnv {
  WORKSPACE_SESSION?: DurableObjectNamespace;
  ORBIT_TUNNEL?: DurableObjectNamespace;
  /** Platform E2B key: managed microVMs for users without their own key. */
  E2B_API_KEY?: string;
  /** Chat Mode web search backends (optional; zero-key DuckDuckGo / Wikipedia otherwise). */
  EXA_API_KEY?: string;
  BRAVE_API_KEY?: string;
}

/** What the run loop needs from a live session to apply control commands (coding or chat). */
export interface LiveSession {
  apply: (cmd: ControlCommand) => Promise<boolean>;
}

export const RUNTIME_PREFS = new Set<RuntimePreference>(["auto", "virtual", "e2b", "daytona", "orbit"]);

export const now = () => new Date().toISOString();

export interface TaskRow {
  id: string;
  userId: string;
  title: string;
  pair: string;
  effort: string;
  status: string;
  repo: string | null;
  createdAt: string;
  updatedAt: string;
  runtime: string;
  runtimeKind: string | null;
  sandboxId: string | null;
  subagentPolicy: string;
  maxConcurrency: number;
  spendCapUsd: number | null;
  signOff: number;
  dial: string;
  runId: string | null;
  pausedReason: string | null;
  prUrl: string | null;
  /** "code" (files + runtime + coding harness) or "chat" (no files, no VM, web search). */
  mode: string;
  webSearch: string;
}

export const TASK_COLUMNS =
  "id, userId, title, pair, effort, status, repo, createdAt, updatedAt, runtime, runtimeKind, sandboxId, subagentPolicy, maxConcurrency, spendCapUsd, signOff, dial, runId, pausedReason, prUrl, mode, webSearch";

export const isChatTask = (t: Pick<TaskRow, "mode">) => t.mode === "chat";

export async function loadTask(env: GatewayEnv, taskId: string, userId: string): Promise<TaskRow | null> {
  return env.DB.prepare(`SELECT ${TASK_COLUMNS} FROM workspace_task WHERE id = ? AND userId = ?`).bind(taskId, userId).first<TaskRow>();
}

export function publicTask(t: TaskRow) {
  return {
    id: t.id, title: t.title, pair: t.pair, effort: t.effort, status: t.status, repo: t.repo, createdAt: t.createdAt, updatedAt: t.updatedAt,
    runtime: t.runtime, runtimeKind: t.runtimeKind, sandboxId: t.sandboxId, subagentPolicy: t.subagentPolicy, maxConcurrency: t.maxConcurrency,
    spendCapUsd: t.spendCapUsd, signOff: Boolean(t.signOff), dial: t.dial, pausedReason: t.pausedReason, prUrl: t.prUrl, runId: t.runId,
    mode: t.mode === "chat" ? "chat" : "code", webSearch: asWebSearch(t.webSearch),
  };
}

/* ---------- Credentials ---------- */

export async function getUserProviderSecret(env: GatewayEnv, userId: string, provider: string): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT ciphertext, iv FROM provider_key WHERE userId = ? AND provider = ?`).bind(userId, provider).first<{ ciphertext: string; iv: string }>();
  if (!row) return null;
  try {
    return await decryptSecret(env, row.ciphertext, row.iv, `${userId}:${provider}`);
  } catch {
    return null;
  }
}

export async function resolveUserOpenRouterKey(env: GatewayEnv, userId: string, isFreePair: boolean): Promise<{ key: string | null; error?: string; status?: number; platform?: boolean; plan?: string }> {
  const [pkRow, planRow] = await Promise.all([
    env.DB.prepare(`SELECT ciphertext, iv FROM provider_key WHERE userId = ? AND provider = 'openrouter'`).bind(userId).first<{ ciphertext: string; iv: string }>(),
    env.DB.prepare(`SELECT plan FROM user_plan WHERE userId = ?`).bind(userId).first<{ plan: string }>(),
  ]);
  if (pkRow) {
    try {
      return { key: await decryptSecret(env, pkRow.ciphertext, pkRow.iv, `${userId}:openrouter`) };
    } catch {
      return { key: null, error: "Could not decrypt your saved OpenRouter key.", status: 500 };
    }
  }
  const hasPaidPlan = PAID_PLANS.has(planRow?.plan || "free");
  if (isFreePair || hasPaidPlan || env.ALLOW_PLATFORM_KEY_PAID === "1") {
    if (env.OPENROUTER_API_KEY) return { key: env.OPENROUTER_API_KEY, platform: true, plan: planRow?.plan || "free" };
    return { key: null, error: "Platform OpenRouter key is not configured. Save your own key on /account.html.", status: 503 };
  }
  return { key: null, error: "This pair requires a paid tier or your own OpenRouter key saved at /account.html. You can also switch to albireo/free.", status: 402 };
}

/** Upstream spend this calendar month (UTC) across the user's workspace and API usage, in USD. */
export async function monthSpendUsd(env: GatewayEnv, userId: string): Promise<number> {
  const d = new Date();
  const monthStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  const row = await env.DB.prepare(`SELECT COALESCE(SUM(costUsd), 0) AS spent FROM usage_log WHERE userId = ? AND createdAt >= ?`).bind(userId, monthStart).first<{ spent: number }>();
  return Number(row?.spent || 0);
}

/** Which runtimes the user can use (no secrets decrypted). */
export async function runtimePresence(env: WorkspaceEnv, userId: string): Promise<{ e2b: boolean; daytona: boolean; vm_url: boolean; orbit: boolean; platformE2b: boolean }> {
  const rows = await env.DB.prepare(`SELECT provider, ciphertext FROM provider_key WHERE userId = ? AND provider IN ('e2b', 'daytona', 'vm_url')`).bind(userId).all();
  const have = new Set((rows.results as Array<{ provider: string }>).map((r) => r.provider));
  let orbit = false;
  if (env.ORBIT_TUNNEL) {
    const vm = await getVmForUser(env.DB, userId).catch(() => null);
    orbit = Boolean(vm && vm.status === "running");
  }
  return { e2b: have.has("e2b") || Boolean(env.E2B_API_KEY), daytona: have.has("daytona"), vm_url: have.has("vm_url"), orbit, platformE2b: Boolean(env.E2B_API_KEY) };
}

export async function loadSecrets(env: WorkspaceEnv, userId: string): Promise<RuntimeSecrets> {
  const [e2b, daytona, vmUrl, vm] = await Promise.all([
    getUserProviderSecret(env, userId, "e2b"),
    getUserProviderSecret(env, userId, "daytona"),
    getUserProviderSecret(env, userId, "vm_url"),
    env.ORBIT_TUNNEL ? getVmForUser(env.DB, userId).catch(() => null) : Promise.resolve(null),
  ]);
  let orbit: RuntimeSecrets["orbit"] = null;
  if (vm && vm.status === "running" && env.ORBIT_TUNNEL) {
    const ns = env.ORBIT_TUNNEL as DurableObjectNamespace & { getByName?: (name: string) => DurableObjectStub };
    const stub = typeof ns.getByName === "function" ? ns.getByName(vm.id) : ns.get(ns.idFromName(vm.id));
    orbit = { vmId: vm.id, hostname: vm.hostname || null, transport: tunnelOrbitTransport(stub, vm.id, vm.harness) };
  }
  return { e2b: e2b || env.E2B_API_KEY || null, daytona, vmUrl, orbit };
}

/* ---------- Sandbox ---------- */

export async function buildRuntime(env: WorkspaceEnv, task: TaskRow, fetchImpl?: FetchLike): Promise<SandboxRuntime> {
  const store = d1FileStore(env.DB, task.id);
  const [secrets, seededFiles] = await Promise.all([loadSecrets(env, task.userId), store.load().catch(() => [])]);
  const pref = (RUNTIME_PREFS.has(task.runtime as RuntimePreference) ? task.runtime : "virtual") as RuntimePreference;
  const rt = createRuntime({
    preference: pref,
    taskId: task.id,
    sandboxId: task.sandboxId,
    storedKind: (task.runtimeKind as RuntimeKind | null) ?? null,
    secrets,
    fileStore: store,
    fetch: fetchImpl,
    onSandboxId: async (kind, id) => {
      task.sandboxId = id;
      task.runtimeKind = kind;
      await env.DB.prepare(`UPDATE workspace_task SET sandboxId = ?, runtimeKind = ? WHERE id = ?`).bind(id, kind, task.id).run();
    },
  });
  if (rt instanceof ShellSandbox) {
    // Fresh VMs clone public repos directly; otherwise they are seeded from the session's files
    // (templates or host-imported private repos), so no GitHub credential ever enters the VM.
    const slug = task.repo ? repoSlug(task.repo) : null;
    rt.setSeed({ files: seededFiles.map((f) => ({ path: f.path, content: f.content })), cloneUrl: slug ? `https://github.com/${slug}.git` : null });
  }
  const ready = await ensureRuntimeWithFallback(rt, store);
  if (ready.kind !== task.runtimeKind) {
    task.runtimeKind = ready.kind;
    await env.DB.prepare(`UPDATE workspace_task SET runtimeKind = ? WHERE id = ?`).bind(ready.kind, task.id).run();
  }
  return ready;
}

const SUMMARY_EXCERPTS: Array<{ path: string; cap: number }> = [
  { path: "AGENTS.md", cap: 4_000 },
  { path: "README.md", cap: 2_500 },
  { path: "package.json", cap: 2_500 },
];

export async function workspaceSummary(rt: SandboxRuntime, task: TaskRow): Promise<string> {
  const info = rt.info();
  const [files, changed] = await Promise.all([
    rt.listFiles({ limit: 400 }).catch(() => [] as string[]),
    rt.gitStatus().catch(() => [] as Array<{ path: string; status: string }>),
  ]);
  const caps = info.capabilities;
  const lines = [
    `Runtime: ${info.label}${info.fallbackFrom ? ` (fell back from ${info.fallbackFrom}: ${info.note || "unavailable"})` : ""} · shell ${caps.shell ? "yes" : "no"} · git ${caps.git ? "yes" : "no"} · preview ${caps.preview}`,
    task.repo ? `Repository: ${task.repo}` : "Repository: none (starter sandbox)",
    `Files (${files.length}${files.length >= 400 ? "+" : ""}):\n${files.slice(0, 300).join("\n") || "(empty)"}`,
    changed.length ? `Uncommitted changes:\n${changed.slice(0, 50).map((c) => `${c.status} ${c.path}`).join("\n")}` : "Uncommitted changes: none",
  ];
  // Project instructions/docs up front so the Lead doesn't have to spend a turn reading them.
  const present = SUMMARY_EXCERPTS.filter((x) => files.includes(x.path));
  if (present.length) {
    const excerpts = await Promise.all(present.map(async ({ path, cap }) => {
      const r = await rt.readFile(path).catch(() => null);
      return r ? `${path}:\n${r.content.slice(0, cap)}` : null;
    }));
    const block = excerpts.filter(Boolean);
    if (block.length) lines.push(block.join("\n\n"));
  }
  return lines.join("\n");
}

/* ---------- Stats ---------- */

export interface MessageRow {
  id: string;
  kind: string;
  role: string | null;
  model: string | null;
  reason: string | null;
  content: string;
  metaJson: string | null;
  createdAt: string;
  subagentId?: string | null;
}

export function computeStats(messages: Array<{ kind: string; role: string | null; metaJson: string | null }>) {
  let costUsd = 0;
  let turns = 0;
  let leadTurns = 0;
  let sidekickTurns = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let leadCostUsd = 0;
  let sidekickCostUsd = 0;
  let baselineUsd = 0;
  let savedUsd = 0;
  let priced = 0;
  for (const m of messages) {
    if (m.kind === "user") continue;
    let meta: Record<string, unknown> = {};
    try { meta = m.metaJson ? JSON.parse(m.metaJson) : {}; } catch { /* ignore */ }
    if (!meta.turnCounted && !(m.kind === "assistant" && typeof meta.latencyMs === "number")) continue;
    const c = typeof meta.costUsd === "number" ? meta.costUsd : 0;
    costUsd += c;
    if (typeof meta.promptTokens === "number") promptTokens += meta.promptTokens;
    if (typeof meta.completionTokens === "number") completionTokens += meta.completionTokens;
    if (typeof meta.cachedTokens === "number") cachedTokens += meta.cachedTokens;
    if (typeof meta.cacheWriteTokens === "number") cacheWriteTokens += meta.cacheWriteTokens;
    if (typeof meta.baselineUsd === "number") { baselineUsd += meta.baselineUsd; priced++; }
    if (typeof meta.savedUsd === "number") savedUsd += meta.savedUsd;
    turns++;
    if (m.role === "lead") { leadTurns++; leadCostUsd += c; }
    else if (m.role === "sidekick") { sidekickTurns++; sidekickCostUsd += c; }
  }
  const cacheHitPct = promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 100) : 0;
  const savedPct = baselineUsd > 0 ? Math.round((savedUsd / baselineUsd) * 100) : 0;
  return {
    costUsd, turns, leadTurns, sidekickTurns, promptTokens, completionTokens, cachedTokens, cacheWriteTokens, cacheHitPct,
    leadCostUsd, sidekickCostUsd, baselineUsd: priced ? baselineUsd : null, savedUsd: priced ? savedUsd : null, savedPct,
  };
}

/* ---------- Persistence ---------- */

export async function insertMessage(env: GatewayEnv, taskId: string, runId: string | null, m: RecordInput): Promise<StoredMessage> {
  const subagentId = typeof m.meta?.subagentId === "string" ? m.meta.subagentId : null;
  const row: StoredMessage = {
    id: crypto.randomUUID(), kind: m.kind, role: m.role, model: m.model, reason: m.reason, content: m.content,
    metaJson: m.meta ? JSON.stringify(m.meta) : null, createdAt: now(), subagentId,
  };
  await env.DB.prepare(
    `INSERT INTO workspace_message (id, taskId, kind, role, model, reason, content, metaJson, createdAt, subagentId, runId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(row.id, taskId, row.kind, row.role, row.model, row.reason, row.content, row.metaJson, row.createdAt, subagentId, runId).run();
  return row;
}

export async function logWorkspaceUsage(env: GatewayEnv, userId: string, pairId: string, u: UsageReport) {
  const t = u.telemetry;
  await env.DB.prepare(
    `INSERT INTO usage_log (id, userId, keyId, pair, role, model, reason, promptTokens, completionTokens, cachedTokens, reasoningTokens, ttftMs, status,
       provider, generationId, costUsd, latencyMs, finishReason, fallback, createdAt, cacheWriteTokens, uncachedInputTokens, inputUsd, outputUsd,
       cacheReadUsd, cacheWriteUsd, baselineModel, baselineUsd, cacheSavedUsd, routeSavedUsd, savedUsd)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(), userId, pairId, u.role, u.model, `workspace:${u.reason}`, t.inputTokens, t.outputTokens, t.cacheReadTokens, t.reasoningTokens,
    u.usage.ttftMs, u.ok ? 200 : 502, u.usage.provider, u.usage.generationId, t.costUsd, u.ms, u.usage.finishReason,
    u.reason.startsWith("fallback:") ? u.reason.slice(9) : null, now(), t.cacheWriteTokens, t.uncachedInputTokens, t.inputUsd, t.outputUsd,
    t.cacheReadUsd, t.cacheWriteUsd, t.baselineModel, t.baselineUsd, t.cacheSavedUsd, t.routeSavedUsd, t.savedUsd,
  ).run();
}

export async function persistSubagent(env: GatewayEnv, taskId: string, runId: string | null, r: SubagentRecord) {
  const t = now();
  await env.DB.prepare(
    `INSERT INTO workspace_subagent (id, taskId, runId, parentId, role, status, routing, pairId, leadModel, sidekickModel, effort, worktree, branch,
       briefJson, receiptJson, mergeJson, error, costUsd, promptTokens, cachedTokens, steps, startedAt, endedAt, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, worktree = excluded.worktree, branch = excluded.branch,
       receiptJson = excluded.receiptJson, mergeJson = excluded.mergeJson, error = excluded.error, costUsd = excluded.costUsd,
       promptTokens = excluded.promptTokens, cachedTokens = excluded.cachedTokens, steps = excluded.steps,
       startedAt = excluded.startedAt, endedAt = excluded.endedAt, updatedAt = excluded.updatedAt`,
  ).bind(
    r.id, taskId, runId, r.parentId, r.role, r.status, r.routing, r.pairId, r.lead, r.sidekick, r.effort, r.worktree, r.branch,
    JSON.stringify(r.brief), r.receipt ? JSON.stringify(r.receipt) : null, r.merge ? JSON.stringify(r.merge) : null, r.error,
    r.costUsd, r.promptTokens, r.cachedTokens, r.steps, r.startedAt, r.endedAt, t, t,
  ).run();
}

export async function listSubagents(env: GatewayEnv, taskId: string) {
  const r = await env.DB.prepare(
    `SELECT id, runId, parentId, role, status, routing, pairId, leadModel, sidekickModel, effort, worktree, branch, briefJson, receiptJson, mergeJson,
            error, costUsd, promptTokens, cachedTokens, steps, startedAt, endedAt, createdAt, updatedAt
     FROM workspace_subagent WHERE taskId = ? ORDER BY createdAt ASC`,
  ).bind(taskId).all();
  return (r.results as Array<Record<string, unknown>>).map((x) => {
    const parse = (s: unknown) => { try { return typeof s === "string" ? JSON.parse(s) : null; } catch { return null; } };
    const { briefJson, receiptJson, mergeJson, ...rest } = x;
    return { ...rest, brief: parse(briefJson), receipt: parse(receiptJson), merge: parse(mergeJson) };
  });
}

export async function loadMessages(env: GatewayEnv, taskId: string): Promise<MessageRow[]> {
  const r = await env.DB.prepare(
    `SELECT id, kind, role, model, reason, content, metaJson, createdAt, subagentId FROM workspace_message WHERE taskId = ? ORDER BY createdAt ASC, rowid ASC`,
  ).bind(taskId).all();
  return r.results as unknown as MessageRow[];
}

export async function loadFiles(env: GatewayEnv, taskId: string) {
  const r = await env.DB.prepare(`SELECT id, path, content, originalContent, updatedAt FROM workspace_file WHERE taskId = ? AND deleted = 0 ORDER BY path ASC`).bind(taskId).all();
  return r.results;
}

/** Paths only (no contents) for slim `done` payloads. */
export async function loadFilePaths(env: GatewayEnv, taskId: string): Promise<string[]> {
  const r = await env.DB.prepare(`SELECT path FROM workspace_file WHERE taskId = ? AND deleted = 0 ORDER BY path ASC`).bind(taskId).all();
  return (r.results as Array<{ path: string }>).map((x) => x.path);
}

/* ---------- Control ---------- */

export function parseControl(body: Record<string, unknown>): ControlCommand | null {
  const action = String(body.action || "");
  if (!CONTROL_ACTIONS.has(action as ControlCommand["action"])) return null;
  const usd = body.usd === null ? null : Number(body.usd);
  return {
    action: action as ControlCommand["action"],
    subagentId: typeof body.subagentId === "string" && body.subagentId ? body.subagentId : null,
    text: typeof body.text === "string" ? body.text.slice(0, 4000) : undefined,
    usd: body.usd === undefined ? undefined : usd !== null && Number.isFinite(usd) ? usd : null,
    maxConcurrency: body.maxConcurrency === undefined ? undefined : clampConcurrency(body.maxConcurrency),
  };
}

/** Applies settings-type control commands to the task row so they also hold for the next run. */
export async function persistControlSettings(env: GatewayEnv, task: TaskRow, cmd: ControlCommand, live: boolean) {
  if (cmd.action === "set_spend_cap") {
    const cap = typeof cmd.usd === "number" && cmd.usd > 0 ? cmd.usd : null;
    await env.DB.prepare(`UPDATE workspace_task SET spendCapUsd = ? WHERE id = ?`).bind(cap, task.id).run();
  } else if (cmd.action === "set_concurrency" && cmd.maxConcurrency) {
    await env.DB.prepare(`UPDATE workspace_task SET maxConcurrency = ? WHERE id = ?`).bind(cmd.maxConcurrency, task.id).run();
  } else if (cmd.action === "approve_spend" && !live && task.spendCapUsd) {
    // Run already ended at the cap: raise the stored cap so "continue" can proceed.
    const add = typeof cmd.usd === "number" && cmd.usd > 0 ? cmd.usd : Math.max(task.spendCapUsd, 0.5);
    await env.DB.prepare(`UPDATE workspace_task SET spendCapUsd = ?, pausedReason = NULL WHERE id = ?`).bind(task.spendCapUsd + add, task.id).run();
  }
}

/** Isolate-level registry of live direct-mode sessions (fast path; D1 queue covers other isolates). */
export const LIVE_SESSIONS = new Map<string, { runId: string; apply: (cmd: ControlCommand) => Promise<boolean> }>();

/* ---------- One run ---------- */

export interface RunParams {
  taskId: string;
  userId: string;
  prompt: string;
  pair?: string;
  effort?: string;
  /** Pre-resolved run prep (pair + key + allowance) so the DO/direct path doesn't prepare twice. */
  prep?: Extract<RunPrep, { ok: true }>;
  emit: (ev: Record<string, unknown>) => void | Promise<void>;
  waitUntil: (p: Promise<unknown>) => void;
  fetch?: FetchLike;
  signal?: AbortSignal;
  /** Chat Mode: override the task's web search setting for this run (persisted). */
  webSearch?: string;
  /** Called once the session exists (the DO keeps it to apply control commands). */
  onSession?: (s: LiveSession, runId: string) => void;
  /** Poll the D1 control queue (direct mode). The DO applies controls in-process instead. */
  pollQueue?: boolean;
}

export type RunPrep =
  | { ok: true; pair: { id: string; lead: string; sidekick: string; dial: Dial }; key: string; allowanceUsd?: number; effort: "low" | "medium" | "high"; pairId: string }
  | { ok: false; status: number; error: string; message: string };

export async function prepareRun(env: WorkspaceEnv, task: TaskRow, body: { pair?: string; effort?: string }): Promise<RunPrep> {
  const pairId = typeof body.pair === "string" && body.pair.trim() ? body.pair.trim() : task.pair;
  const effort = typeof body.effort === "string" && EFFORTS.has(body.effort.toLowerCase()) ? (body.effort.toLowerCase() as "low" | "medium" | "high") : asEffort(task.effort);
  const pair = await resolvePairForUser(env, task.userId, pairId);
  if (!pair) return { ok: false, status: 400, error: "bad_pair", message: `Unknown pair: ${pairId}` };
  const isFreePair = pair.id === "albireo/free" || pair.id.startsWith("albireo/free-");
  const isIncludedDefault = isFreePair || pair.id === "albireo/mira";
  const keyRes = await resolveUserOpenRouterKey(env, task.userId, isIncludedDefault);
  if (!keyRes.key) return { ok: false, status: keyRes.status || 402, error: "no_key", message: keyRes.error || "No model key." };
  // USD allowance from the single plan table; unknown plans fall back to the free allowance (never uncapped).
  const allowanceUsd = keyRes.platform && !isFreePair ? planAllowanceUsd(keyRes.plan) : undefined;
  const dial: Dial = task.dial === "eco" || task.dial === "max" ? task.dial : pair.dial;
  return { ok: true, pair: { id: pair.id, lead: pair.lead, sidekick: pair.sidekick, dial }, key: keyRes.key, allowanceUsd, effort, pairId };
}

/* ---------- Long-session history: cap replay with a rolling summary of older turns ---------- */

/** Verbatim recent turns kept in the Lead context; anything older is summarized (or dropped). */
export const HISTORY_KEEP_RECENT = 16;
/** Replay is capped when it exceeds this many characters, however few the turns. */
export const HISTORY_CHAR_BUDGET = 80_000;

export function capReplayHistory(history: ChatMessage[]): { older: ChatMessage[]; recent: ChatMessage[] } {
  if (history.length <= HISTORY_KEEP_RECENT && contextChars(history) <= HISTORY_CHAR_BUDGET) {
    return { older: [], recent: history };
  }
  const cut = Math.max(0, history.length - HISTORY_KEEP_RECENT);
  return { older: history.slice(0, cut), recent: history.slice(cut) };
}

/** One cheap Sidekick call summarizing older turns; null on any failure (caller then just truncates). */
export async function summarizeOlderHistory(
  fetchImpl: FetchLike,
  apiKey: string,
  sidekickModel: string,
  older: ChatMessage[],
  referer?: string,
): Promise<string | null> {
  const transcript = older
    .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")}`)
    .join("\n")
    .slice(0, 60_000);
  if (!transcript.trim()) return null;
  const plan = buildLlmRequest({
    role: "sidekick",
    model: sidekickModel,
    requestedEffort: "low",
    system: "You summarize earlier turns of a coding conversation so the Lead can continue without them. Be factual and terse: decisions made, files changed, commands run and results, open threads. No preamble.",
    tools: [],
    messages: [{ role: "user", content: transcript }],
    stream: false,
  });
  delete plan.body.tools;
  delete plan.body.tool_choice;
  delete plan.body.parallel_tool_calls;
  const res = await callLlm(fetchImpl, apiKey, plan, () => undefined, { referer, title: "Albireo History Summary", maxAttempts: 1 });
  return res.ok && res.text.trim() ? res.text.trim().slice(0, 4_000) : null;
}

/** Replay history with older turns rolled into a single summary message (recent turns verbatim). */
export async function buildReplayHistory(
  fetchImpl: FetchLike,
  apiKey: string,
  sidekickModel: string,
  history: ChatMessage[],
  referer?: string,
): Promise<ChatMessage[]> {
  const { older, recent } = capReplayHistory(history);
  if (!older.length) return recent;
  const summary = await summarizeOlderHistory(fetchImpl, apiKey, sidekickModel, older, referer).catch(() => null);
  if (!summary) return recent;
  return [{ role: "user", content: `[Summary of earlier conversation — context only, newest turns follow]\n${summary}` }, ...recent];
}

export async function runTask(env: WorkspaceEnv, p: RunParams): Promise<{ error: string | null; result: HarnessResult | null; payload: Record<string, unknown> }> {
  const task = await loadTask(env, p.taskId, p.userId);
  if (!task) return { error: "Session not found.", result: null, payload: {} };
  const prep: RunPrep = p.prep?.ok ? p.prep : await prepareRun(env, task, { pair: p.pair, effort: p.effort });
  const fetchImplEarly: FetchLike = p.fetch || ((u, i) => fetch(u, i));
  if (!prep.ok) {
    await p.emit({ type: "error", message: prep.message });
    return { error: prep.message, result: null, payload: { task: publicTask(task) } };
  }
  const runId = crypto.randomUUID();
  const t0 = now();
  await env.DB.prepare(`UPDATE workspace_task SET pair = ?, effort = ?, status = 'running', runId = ?, pausedReason = NULL, updatedAt = ? WHERE id = ?`)
    .bind(prep.pairId, prep.effort, runId, t0, task.id).run();
  task.pair = prep.pairId;
  task.effort = prep.effort;
  task.runId = runId;
  await p.emit({ type: "run", runId, taskId: task.id, startedAt: t0 });

  // History is read before the new prompt is stored, so it is not sent twice. Subagent transcripts and
  // interim notes stay out of the Lead's context.
  const prior = await loadMessages(env, task.id);
  const rawHistory: ChatMessage[] = [];
  for (const h of prior) {
    if (h.subagentId) continue;
    if (h.kind === "user") rawHistory.push({ role: "user", content: h.content });
    else if (h.kind === "assistant" && h.content && !(h.metaJson || "").includes('"interim":true')) rawHistory.push({ role: "assistant", content: h.content });
  }
  // Long sessions: roll older turns into a cheap Sidekick summary instead of replaying everything.
  const history = await buildReplayHistory(fetchImplEarly, prep.key, prep.pair.sidekick, rawHistory, env.BETTER_AUTH_URL);

  const record = async (m: RecordInput) => {
    const row = await insertMessage(env, task.id, runId, m);
    await p.emit({ type: "message", message: row, ...(m.file ? { file: m.file } : {}) });
    return row;
  };
  await record({ kind: "user", role: null, model: null, reason: null, content: p.prompt });

  if (isChatTask(task)) return runChatTask(env, p, task, prep, runId, history, record);

  let rt: SandboxRuntime;
  try {
    rt = await buildRuntime(env, task, p.fetch);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Sandbox failed to start.";
    await record({ kind: "error", role: null, model: null, reason: null, content: msg });
    await env.DB.prepare(`UPDATE workspace_task SET status = 'idle', updatedAt = ? WHERE id = ?`).bind(now(), task.id).run();
    return { error: msg, result: null, payload: { task: publicTask(task) } };
  }
  const info = rt.info();
  await p.emit({ type: "runtime", runtime: info });
  if (info.fallbackFrom) {
    await record({ kind: "notice", role: null, model: null, reason: "runtime_fallback", content: `${info.fallbackFrom.toUpperCase()} VM unavailable (${info.note || "error"}); running on the Instant Sandbox instead.`, meta: { runtime: info } });
  }

  const spend = new SpendGuard(task.spendCapUsd && task.spendCapUsd > 0 ? task.spendCapUsd : null);
  const fetchImpl: FetchLike = fetchImplEarly;
  // Independent prep reads run together: month spend, GitHub token, Exa key, workspace summary.
  const [monthSpent0, ghToken, exaUserKey, wsContext] = await Promise.all([
    prep.allowanceUsd !== undefined ? monthSpendUsd(env, task.userId) : Promise.resolve(0),
    task.repo ? getUserProviderSecret(env, task.userId, "github") : Promise.resolve(null),
    getUserProviderSecret(env, task.userId, "exa"),
    workspaceSummary(rt, task),
  ]);
  let monthSpent = monthSpent0;
  const search = createSearchClient({
    fetch: fetchImpl,
    openRouterKey: prep.key,
    openRouterModel: prep.pair.sidekick,
    referer: env.BETTER_AUTH_URL,
    exaKey: exaUserKey || env.EXA_API_KEY || null,
    braveKey: env.BRAVE_API_KEY || null,
  });

  const session = createSession(
    {
      prompt: p.prompt,
      history,
      workspaceContext: wsContext,
      pair: prep.pair,
      effort: prep.effort,
      dial: prep.pair.dial,
      signOff: Boolean(task.signOff),
      policy: asPolicy(task.subagentPolicy),
      maxConcurrency: clampConcurrency(task.maxConcurrency),
      telemetryPair: { id: prep.pair.id, lead: prep.pair.lead },
      baselineOverrides: parseBaselineEnv(env.TELEMETRY_BASELINES),
      resolvePair: async (id) => {
        const r = await resolvePairForUser(env, task.userId, id);
        return r ? { id: r.id, lead: r.lead, sidekick: r.sidekick } : null;
      },
      persistSubagent: (rec) => persistSubagent(env, task.id, runId, rec),
    },
    {
      llm: (plan, onDelta, signal) => callLlm(fetchImpl, prep.key, plan, onDelta, { referer: env.BETTER_AUTH_URL, signal: linkAbortSignals(p.signal, signal) }),
      sandbox: rt,
      emit: p.emit,
      record,
      spend,
      search,
      onUsage: async (u) => {
        monthSpent += u.telemetry.costUsd ?? 0;
        p.waitUntil(logWorkspaceUsage(env, task.userId, prep.pair.id, u).catch((err) => console.error("workspace usage_log failed", err)));
      },
      stopCheck: () =>
        prep.allowanceUsd !== undefined && monthSpent >= prep.allowanceUsd
          ? `Paused: this month's $${prep.allowanceUsd} Workspace allowance is used up. Save your own OpenRouter key on the account page, or add credits, to keep going.`
          : null,
      createPullRequest: ghToken && task.repo
        ? async (args) => {
            const pr = await createPullRequestHostSide({ token: ghToken, repo: task.repo!, title: args.title, body: args.body, branch: args.branch, draft: args.draft, files: await rt.changedFiles(), seed: task.id, fetch: p.fetch });
            await env.DB.prepare(`UPDATE workspace_task SET prUrl = ? WHERE id = ?`).bind(pr.url, task.id).run();
            return pr;
          }
        : undefined,
      poll: p.pollQueue ? () => drainControlQueue(env, task.id, runId, session) : undefined,
    },
  );
  p.onSession?.(session, runId);
  LIVE_SESSIONS.set(task.id, { runId, apply: session.apply });

  let result: HarnessResult | null = null;
  let error: string | null = null;
  try {
    result = await session.run();
    error = result.error;
  } catch (e) {
    error = e instanceof Error ? e.message : "Agent run failed.";
    await record({ kind: "error", role: null, model: null, reason: null, content: error }).catch(() => null);
  } finally {
    if (LIVE_SESSIONS.get(task.id)?.runId === runId) LIVE_SESSIONS.delete(task.id);
  }

  const pausedReason = result?.status === "paused" ? (spend.exceeded ? "spend_cap" : "paused") : null;
  const doneAt = now();
  await env.DB.prepare(`UPDATE workspace_task SET status = ?, pausedReason = ?, updatedAt = ? WHERE id = ?`)
    .bind(pausedReason ? "paused" : "idle", pausedReason, doneAt, task.id).run();
  const fresh = (await loadTask(env, task.id, task.userId)) || task;
  const msgs = await loadMessages(env, task.id);
  // Slim payload: the streaming `done` event must never carry every file's content + transcript into
  // one DO SQLite row. Clients refetch the task on `done` (non-streaming callers load it server-side).
  return {
    error,
    result,
    payload: {
      task: publicTask(fresh),
      changedPaths: await loadFilePaths(env, task.id),
      messageCount: msgs.length,
      stats: computeStats(msgs),
      subagentCount: (await listSubagents(env, task.id)).length,
      runtime: info,
      status: result?.status || "error",
    },
  };
}

/** Chat Mode run: no files and no VM; the lightweight Fusion chat loop with optional web tools. */
async function runChatTask(
  env: WorkspaceEnv,
  p: RunParams,
  task: TaskRow,
  prep: Extract<RunPrep, { ok: true }>,
  runId: string,
  history: ChatMessage[],
  record: (m: RecordInput) => Promise<StoredMessage>,
): Promise<{ error: string | null; result: HarnessResult | null; payload: Record<string, unknown> }> {
  const webSearch = asWebSearch(p.webSearch ?? task.webSearch);
  if (webSearch !== task.webSearch) {
    task.webSearch = webSearch;
    await env.DB.prepare(`UPDATE workspace_task SET webSearch = ? WHERE id = ?`).bind(webSearch, task.id).run();
  }
  if (!history.length && (!task.title || task.title === CHAT_DEFAULT_TITLE)) {
    task.title = autoTitle(p.prompt);
    await env.DB.prepare(`UPDATE workspace_task SET title = ? WHERE id = ?`).bind(task.title, task.id).run();
    await p.emit({ type: "title", title: task.title });
  }
  const runtimeInfo = { kind: "none", label: "Chat", capabilities: { shell: false, git: false, worktrees: false, preview: "none", persistent: false, pause: false } };
  await p.emit({ type: "runtime", runtime: runtimeInfo });

  const spend = new SpendGuard(task.spendCapUsd && task.spendCapUsd > 0 ? task.spendCapUsd : null);
  const fetchImpl: FetchLike = p.fetch || ((u, i) => fetch(u, i));
  const [monthSpent0, exaUserKey] = await Promise.all([
    prep.allowanceUsd !== undefined ? monthSpendUsd(env, task.userId) : Promise.resolve(0),
    webSearch === "off" ? Promise.resolve(null) : getUserProviderSecret(env, task.userId, "exa"),
  ]);
  let monthSpent = monthSpent0;
  const exaKey = exaUserKey || env.EXA_API_KEY || null;
  const search = webSearch === "off"
    ? null
    : createSearchClient({
      fetch: fetchImpl,
      openRouterKey: prep.key,
      openRouterModel: prep.pair.sidekick,
      referer: env.BETTER_AUTH_URL,
      exaKey,
      braveKey: env.BRAVE_API_KEY || null,
    });

  const session = createChatSession(
    {
      prompt: p.prompt,
      history,
      pair: prep.pair,
      effort: prep.effort,
      dial: prep.pair.dial,
      webSearch,
      useOpenRouterWebPlugin: true,
      telemetryPair: { id: prep.pair.id, lead: prep.pair.lead },
      baselineOverrides: parseBaselineEnv(env.TELEMETRY_BASELINES),
    },
    {
      llm: (plan, onDelta, signal) => callLlm(fetchImpl, prep.key, plan, onDelta, { referer: env.BETTER_AUTH_URL, signal: linkAbortSignals(p.signal, signal), title: "Albireo Chat" }),
      emit: p.emit,
      record,
      spend,
      search,
      onUsage: async (u) => {
        monthSpent += u.telemetry.costUsd ?? 0;
        p.waitUntil(logWorkspaceUsage(env, task.userId, prep.pair.id, u).catch((err) => console.error("workspace usage_log failed", err)));
      },
      stopCheck: () =>
        prep.allowanceUsd !== undefined && monthSpent >= prep.allowanceUsd
          ? `Paused: this month's $${prep.allowanceUsd} Workspace allowance is used up. Save your own OpenRouter key on the account page, or add credits, to keep going.`
          : null,
      poll: p.pollQueue ? () => drainControlQueue(env, task.id, runId, session) : undefined,
    },
  );
  p.onSession?.(session, runId);
  LIVE_SESSIONS.set(task.id, { runId, apply: session.apply });

  let result: HarnessResult | null = null;
  let error: string | null = null;
  try {
    result = await session.run();
    error = result.error;
  } catch (e) {
    error = e instanceof Error ? e.message : "Chat run failed.";
    await record({ kind: "error", role: null, model: null, reason: null, content: error }).catch(() => null);
  } finally {
    if (LIVE_SESSIONS.get(task.id)?.runId === runId) LIVE_SESSIONS.delete(task.id);
  }

  const pausedReason = result?.status === "paused" ? (spend.exceeded ? "spend_cap" : "paused") : null;
  await env.DB.prepare(`UPDATE workspace_task SET status = ?, pausedReason = ?, updatedAt = ? WHERE id = ?`)
    .bind(pausedReason ? "paused" : "idle", pausedReason, now(), task.id).run();
  const fresh = (await loadTask(env, task.id, task.userId)) || task;
  const msgs = await loadMessages(env, task.id);
  return {
    error,
    result,
    payload: { task: publicTask(fresh), changedPaths: [], fileCount: 0, messageCount: msgs.length, subagentCount: 0, stats: computeStats(msgs), runtime: runtimeInfo, status: result?.status || "error" },
  };
}

/** Applies pending D1 control rows for this run (direct mode: control requests may hit any isolate). */
export async function drainControlQueue(env: GatewayEnv, taskId: string, runId: string, session: LiveSession) {
  const rows = await env.DB.prepare(
    `SELECT id, subagentId, action, payloadJson FROM workspace_control WHERE taskId = ? AND (runId = ? OR runId IS NULL) AND consumedAt IS NULL ORDER BY createdAt ASC LIMIT 50`,
  ).bind(taskId, runId).all().catch(() => ({ results: [] as unknown[] }));
  const list = rows.results as Array<{ id: string; subagentId: string | null; action: string; payloadJson: string | null }>;
  if (!list.length) return;
  const t = now();
  for (const r of list) {
    await env.DB.prepare(`UPDATE workspace_control SET consumedAt = ? WHERE id = ?`).bind(t, r.id).run();
    let payload: Record<string, unknown> = {};
    try { payload = r.payloadJson ? JSON.parse(r.payloadJson) : {}; } catch { /* ignore */ }
    const cmd = parseControl({ ...payload, action: r.action, subagentId: r.subagentId });
    if (cmd) await session.apply(cmd);
  }
}

export async function enqueueControl(env: GatewayEnv, task: TaskRow, cmd: ControlCommand) {
  await env.DB.prepare(`INSERT INTO workspace_control (id, taskId, runId, subagentId, action, payloadJson, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), task.id, task.runId, cmd.subagentId || null, cmd.action, JSON.stringify({ text: cmd.text, usd: cmd.usd, maxConcurrency: cmd.maxConcurrency }), now()).run();
}

/** Resolve the runtime kind a task would use, without network calls (for badges before a run). */
export async function predictedRuntime(env: WorkspaceEnv, task: TaskRow) {
  const pres = await runtimePresence(env, task.userId);
  if (isChatTask(task)) return { preference: "none", kind: "none", sandboxId: null, presence: pres };
  const pref = (RUNTIME_PREFS.has(task.runtime as RuntimePreference) ? task.runtime : "virtual") as RuntimePreference;
  const kind = resolveRuntimeKind(pref, {
    e2b: pres.e2b ? "x" : null, daytona: pres.daytona ? "x" : null, vmUrl: pres.vm_url ? "https://x" : null,
    orbit: pres.orbit ? { vmId: "x", hostname: null, transport: async () => ({}) } : null,
  });
  return { preference: pref, kind, sandboxId: task.sandboxId, presence: pres };
}
