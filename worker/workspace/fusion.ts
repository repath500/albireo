// Workspace Fusion engine: request building with gateway parity (reasoning effort, Sidekick policy,
// explicit prompt-cache breakpoints, provider preferences), OpenRouter SSE streaming, session
// affinity, verification-driven routing, delegation briefs / handoff receipts, boundary-safe
// compaction and spend caps. Everything here is pure or takes an injected `fetch`, so it is unit-tested
// without a Worker runtime.
import { sidekickPolicy, supportsExplicitCacheControl } from "../catalog";
import type { SessionAffinity } from "../gateway";
import { absorbUsage, emptyUsage, type UpstreamUsage } from "../telemetry";

export type Effort = "low" | "medium" | "high";
export type FusionRole = "lead" | "sidekick";
export type Dial = "eco" | "balanced" | "max";
export type ChatMessage = Record<string, unknown> & { role: string };
export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
  cache_control?: { type: "ephemeral" };
}

/** Prompt-cache TTL the affinity window mirrors (Anthropic / OpenAI 5-minute ephemeral prefix). */
export const CACHE_WARM_MS = 5 * 60_000;
export const LEAD_MAX_OUTPUT_TOKENS = 16_384;
export const SIDEKICK_MAX_OUTPUT_TOKENS = 16_384;
/** Leads get a generous header deadline; a stuck Lead stream is still cut off after this much silence. */
export const LEAD_HEADER_TIMEOUT_MS = 60_000;
export const LEAD_IDLE_TIMEOUT_MS = 180_000;
export const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

const EFFORT_RANK: Record<Effort, number> = { low: 0, medium: 1, high: 2 };

export function asEffort(v: unknown, fallback: Effort = "medium"): Effort {
  const s = String(v || "").toLowerCase();
  return s === "low" || s === "medium" || s === "high" ? s : fallback;
}

/**
 * Reasoning effort actually sent upstream. Leads use the requested effort. Sidekicks with a
 * `defaultEffort` step-down (Particle-1, Inkling-2-Mini → low) are stepped down unless the user
 * explicitly asked for High, mirroring the gateway's "unless x-albireo-effort is set" rule.
 */
export function effectiveEffort(role: FusionRole, model: string, requested: Effort): Effort {
  if (role !== "sidekick") return requested;
  const pol = sidekickPolicy(model);
  if (pol.defaultEffort && requested !== "high" && EFFORT_RANK[pol.defaultEffort] < EFFORT_RANK[requested]) {
    return pol.defaultEffort;
  }
  return requested;
}

/* ====================================================================================
 * 1. Request building (gateway parity + explicit cache breakpoints, byte-stable prefix)
 * ==================================================================================== */

export interface LlmCallPlan {
  role: FusionRole;
  model: string;
  effort: Effort;
  body: Record<string, unknown>;
  /** Deadline for response headers (Sidekick: policy.streamHeaderTimeoutMs). */
  headerTimeoutMs: number;
  /** Max silence between stream chunks before the call is treated as stalled. */
  idleTimeoutMs: number;
  cacheBreakpoints: number;
}

export interface WebAnnotation {
  url: string;
  title: string;
  content: string;
  domain: string;
}

export type WebPluginOption = boolean | { maxResults?: number; engine?: "native" | "exa" };

export interface BuildRequestInput {
  role: FusionRole;
  model: string;
  requestedEffort: Effort;
  system: string;
  tools: ToolDef[];
  messages: ChatMessage[];
  stream?: boolean;
  /** Enable OpenRouter's built-in web search plugin (`plugins: [{ id: "web", ... }]`) on this Fusion call. */
  webPlugin?: WebPluginOption;
}

const EPHEMERAL = { type: "ephemeral" } as const;

function asBlocks(content: unknown): unknown {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content;
}

function markLastBlock(content: unknown): unknown {
  const blocks = asBlocks(content);
  if (!Array.isArray(blocks) || blocks.length === 0) return content;
  const copy = blocks.map((b) => (b && typeof b === "object" ? { ...(b as Record<string, unknown>) } : b));
  const last = copy[copy.length - 1];
  if (last && typeof last === "object") (last as Record<string, unknown>).cache_control = EPHEMERAL;
  return copy;
}

/**
 * Indexes (into `messages`, excluding the system prompt) that get a rolling cache breakpoint: the
 * newest message, and the newest message of the previous request (the one just before the latest
 * assistant turn), so request N+1 reads the prefix that request N wrote.
 */
export function rollingBreakpointIndexes(messages: ChatMessage[]): number[] {
  const out: number[] = [];
  const last = messages.length - 1;
  if (last < 0) return out;
  if (messages[last].role !== "assistant") out.push(last);
  for (let i = last; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      const prev = i - 1;
      if (prev >= 0 && messages[prev].role !== "assistant" && !out.includes(prev)) out.push(prev);
      break;
    }
  }
  return out.sort((a, b) => a - b);
}

/**
 * Builds the OpenRouter body for one harness turn. The stored context is never mutated: cache
 * markers and block conversion are applied to copies, so the system prompt, tool schemas and every
 * earlier message serialise identically on each turn (only the rolling markers move).
 */
export function buildLlmRequest(input: BuildRequestInput): LlmCallPlan {
  const { role, model, system, tools, messages } = input;
  const stream = input.stream !== false;
  const effort = effectiveEffort(role, model, input.requestedEffort);
  const cacheable = supportsExplicitCacheControl(model);
  const isAnthropic = model.toLowerCase().startsWith("anthropic/");
  let breakpoints = 0;

  // Tool schemas render before the system prompt for Anthropic, so the system breakpoint already
  // covers them; Anthropic also accepts an explicit marker on the last tool, which we add (max 4).
  let toolList: ToolDef[] = tools;
  if (cacheable && isAnthropic && tools.length) {
    toolList = tools.map((t, i) => (i === tools.length - 1 ? { ...t, cache_control: EPHEMERAL } : t));
    breakpoints++;
  }

  const sys: ChatMessage = cacheable
    ? { role: "system", content: [{ type: "text", text: system, cache_control: EPHEMERAL }] }
    : { role: "system", content: system };
  if (cacheable) breakpoints++;

  let msgs: ChatMessage[] = messages;
  if (cacheable) {
    const marks = new Set(rollingBreakpointIndexes(messages).slice(-(4 - breakpoints)));
    msgs = messages.map((m, i) => {
      // Assistant turns keep their original shape (tool_calls + string content).
      if (m.role === "assistant") return m;
      const content = marks.has(i) ? markLastBlock(m.content) : asBlocks(m.content);
      return { ...m, content };
    });
    breakpoints += marks.size;
  }

  const body: Record<string, unknown> = {
    model,
    messages: [sys, ...msgs],
    tools: toolList,
    tool_choice: "auto",
    parallel_tool_calls: true,
    reasoning: { effort },
    stream,
    usage: { include: true },
  };
  if (stream) body.stream_options = { include_usage: true };
  if (input.webPlugin) {
    const cfg = typeof input.webPlugin === "object" ? input.webPlugin : {};
    const plugin: Record<string, unknown> = { id: "web", max_results: Math.max(1, Math.min(10, Math.round(cfg.maxResults ?? 5))) };
    if (cfg.engine) plugin.engine = cfg.engine;
    body.plugins = [plugin];
  }

  let headerTimeoutMs = LEAD_HEADER_TIMEOUT_MS;
  let idleTimeoutMs = LEAD_IDLE_TIMEOUT_MS;
  if (role === "sidekick") {
    const pol = sidekickPolicy(model);
    const cap = Math.min(SIDEKICK_MAX_OUTPUT_TOKENS, pol.maxOutputTokens);
    body.max_tokens = Math.max(cap, pol.minOutputTokens ?? 0);
    body.provider = pol.provider ?? { sort: "throughput", allow_fallbacks: true };
    headerTimeoutMs = stream ? pol.streamHeaderTimeoutMs : pol.timeoutMs;
    idleTimeoutMs = pol.timeoutMs;
  } else {
    body.max_tokens = LEAD_MAX_OUTPUT_TOKENS;
    // Leads also prefer high-throughput endpoints so interactive coding never hits a slow bargain host.
    body.provider = { sort: "throughput", allow_fallbacks: true };
  }
  return { role, model, effort, body, headerTimeoutMs, idleTimeoutMs, cacheBreakpoints: breakpoints };
}

/* ====================================================================================
 * 2. Streaming (OpenRouter SSE → deltas, tool calls, usage)
 * ==================================================================================== */

export interface StreamDelta {
  kind: "text" | "reasoning" | "tool";
  text: string;
  /** For `tool`: the tool name once known. */
  name?: string;
  index?: number;
}

export interface AccumulatedToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export class ChatStreamAccumulator {
  usage: UpstreamUsage = emptyUsage();
  text = "";
  reasoning = "";
  annotations: WebAnnotation[] = [];
  finishReason: string | null = null;
  error: string | null = null;
  private calls: AccumulatedToolCall[] = [];
  private buf = "";

  private absorbAnnotations(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const a = item as Record<string, unknown>;
      const cit = (a.url_citation && typeof a.url_citation === "object" ? a.url_citation : a) as Record<string, unknown>;
      const url = typeof cit.url === "string" ? cit.url.trim() : "";
      if (!url || !/^https?:\/\//i.test(url)) continue;
      if (this.annotations.some((x) => x.url === url)) continue;
      let domain = "";
      try { domain = new URL(url).hostname.replace(/^www\./, ""); } catch { /* ignore */ }
      this.annotations.push({
        url,
        title: (typeof cit.title === "string" && cit.title.trim()) || domain || url,
        content: typeof cit.content === "string" ? cit.content.trim().slice(0, 600) : "",
        domain,
      });
    }
  }

  /** Feeds raw SSE text; returns the user-visible deltas it contained. */
  push(chunk: string): StreamDelta[] {
    this.buf += chunk;
    const out: StreamDelta[] = [];
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      this.line(line, out);
    }
    return out;
  }

  end(): StreamDelta[] {
    const out: StreamDelta[] = [];
    if (this.buf.trim()) this.line(this.buf.trim(), out);
    this.buf = "";
    return out;
  }

  /** Parses a complete non-streaming JSON completion (some providers ignore `stream: true`). */
  absorbJson(raw: string): void {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      this.error = "unparseable_response";
      return;
    }
    absorbUsage(this.usage, j);
    if (j.error) {
      this.error = String((j.error as Record<string, unknown>)?.message || "upstream_error");
      return;
    }
    const c = Array.isArray(j.choices) ? (j.choices[0] as Record<string, unknown>) : null;
    const m = (c?.message || {}) as Record<string, unknown>;
    if (typeof m.content === "string") this.text += m.content;
    if (typeof m.reasoning === "string") this.reasoning += m.reasoning;
    this.absorbAnnotations(m.annotations);
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls as Array<Record<string, unknown>>) {
        const fn = (tc.function || {}) as Record<string, unknown>;
        this.calls.push({
          id: String(tc.id || `call_${this.calls.length}`),
          type: "function",
          function: { name: String(fn.name || ""), arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}) },
        });
      }
    }
    if (typeof c?.finish_reason === "string") this.finishReason = c.finish_reason;
  }

  toolCalls(): AccumulatedToolCall[] {
    return this.calls.filter((c) => c.function.name).map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
  }

  private line(line: string, out: StreamDelta[]) {
    if (!line || line.startsWith(":")) return; // OpenRouter keep-alive comments
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    absorbUsage(this.usage, j);
    if (j.error) {
      const e = j.error as Record<string, unknown>;
      this.error = String(e?.message || "upstream_error");
      return;
    }
    const choices = Array.isArray(j.choices) ? (j.choices as Array<Record<string, unknown>>) : [];
    const c = choices[0];
    if (!c) return;
    if (typeof c.finish_reason === "string") this.finishReason = c.finish_reason;
    const d = (c.delta || c.message || {}) as Record<string, unknown>;
    if (typeof d.content === "string" && d.content) {
      this.text += d.content;
      out.push({ kind: "text", text: d.content });
    }
    if (typeof d.reasoning === "string" && d.reasoning) {
      this.reasoning += d.reasoning;
      out.push({ kind: "reasoning", text: d.reasoning });
    }
    this.absorbAnnotations(d.annotations);
    if (c.message && typeof c.message === "object") this.absorbAnnotations((c.message as Record<string, unknown>).annotations);
    if (Array.isArray(d.tool_calls)) {
      for (const raw of d.tool_calls as Array<Record<string, unknown>>) {
        const idx = typeof raw.index === "number" ? raw.index : this.calls.length;
        while (this.calls.length <= idx) this.calls.push({ id: "", type: "function", function: { name: "", arguments: "" } });
        const slot = this.calls[idx];
        if (typeof raw.id === "string" && raw.id) slot.id = raw.id;
        const fn = (raw.function || {}) as Record<string, unknown>;
        if (typeof fn.name === "string" && fn.name) {
          const isNew = !slot.function.name;
          slot.function.name += fn.name;
          if (isNew) out.push({ kind: "tool", text: "", name: slot.function.name, index: idx });
        }
        if (typeof fn.arguments === "string") slot.function.arguments += fn.arguments;
      }
    }
  }
}

export interface LlmResult {
  ok: boolean;
  status: number;
  /** Why the turn is unusable (timeouts, 5xx, empty output); null when usable. */
  failure: string | null;
  /** Human-readable error for terminal failures. */
  error: string | null;
  text: string;
  reasoning: string;
  toolCalls: AccumulatedToolCall[];
  annotations?: WebAnnotation[];
  usage: UpstreamUsage;
  finishReason: string | null;
  ms: number;
  ttftMs: number | null;
  /** Server-hinted retry delay (Retry-After), when the provider sent one. */
  retryAfterMs?: number;
}

/** True for provider rejections caused by an over-long prompt (compact/truncate and retry once). */
export function isContextLengthFailure(res: Pick<LlmResult, "status" | "error">): boolean {
  if (res.status === 413) return true;
  return res.status === 400 && /context|too long|maximum|max_tokens|prompt is too long|exceeds/i.test(res.error || "");
}

/** True for transient failures worth retrying before any token streamed (429 / 5xx / stall / unreachable). */
export function isRetryableLlmFailure(res: Pick<LlmResult, "ok" | "status" | "failure" | "error">): boolean {
  if (res.ok || res.failure === "aborted") return false;
  if (res.status === 429 || res.status >= 500) return true;
  if (res.failure && ["sidekick_timeout", "upstream_unreachable", "upstream_error"].includes(res.failure)) return true;
  return /overloaded|rate.?limit|timed? ?out|temporarily unavailable/i.test(res.error || "");
}

/** Equal-jitter exponential backoff for LLM retries, honoring a Retry-After hint (capped). */
export function llmRetryDelayMs(attempt: number, retryAfterMs?: number | null, baseMs = 300): number {
  if (retryAfterMs && retryAfterMs > 0) return Math.min(Math.round(retryAfterMs), 5_000);
  const exp = Math.min(4_000, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

const retrySleep = (ms: number, signal?: AbortSignal) =>
  new Promise<boolean>((resolve) => {
    if (signal?.aborted) return resolve(false);
    const t = setTimeout(() => { cleanup(); resolve(true); }, ms);
    const onAbort = () => { cleanup(); resolve(false); };
    const cleanup = () => { clearTimeout(t); signal?.removeEventListener("abort", onAbort); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** One AbortSignal that fires when either input does (per-run signal + per-RunControl signal). */
export function linkAbortSignals(a?: AbortSignal | null, b?: AbortSignal | null): AbortSignal | undefined {
  if (!a) return b || undefined;
  if (!b) return a;
  if (a.aborted || b.aborted) {
    const c = new AbortController();
    c.abort();
    return c.signal;
  }
  const c = new AbortController();
  const on = () => c.abort();
  a.addEventListener("abort", on, { once: true });
  b.addEventListener("abort", on, { once: true });
  return c.signal;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * One streaming upstream call. The header deadline covers only the response headers (so a live
 * stream is never cut off) and the idle deadline is reset on every chunk.
 */
export interface CallLlmOptions {
  url?: string;
  referer?: string;
  title?: string;
  signal?: AbortSignal;
  /** Max attempts for retryable pre-token failures (default 3). */
  maxAttempts?: number;
  /** Backoff base in ms (default 300); tests pass a tiny value. */
  retryBaseMs?: number;
}

/** One upstream attempt; see `callLlm` for the retrying wrapper used everywhere. */
export async function callLlmOnce(
  fetchImpl: FetchLike,
  apiKey: string,
  plan: LlmCallPlan,
  onDelta: (d: StreamDelta) => void | Promise<void>,
  opts: CallLlmOptions = {},
): Promise<LlmResult> {
  const t0 = Date.now();
  const acc = new ChatStreamAccumulator();
  const ac = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => ac.abort();
  opts.signal?.addEventListener("abort", onOuterAbort);
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => { timedOut = true; ac.abort(); }, plan.headerTimeoutMs);
  const arm = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timedOut = true; ac.abort(); }, ms);
  };
  const result = (over: Partial<LlmResult>): LlmResult => ({
    ok: false, status: 0, failure: null, error: null,
    text: acc.text, reasoning: acc.reasoning, toolCalls: acc.toolCalls(),
    ...(acc.annotations.length ? { annotations: acc.annotations } : {}),
    usage: acc.usage,
    finishReason: acc.finishReason, ms: Date.now() - t0, ttftMs: acc.usage.ttftMs, ...over,
  });
  try {
    const res = await fetchImpl(opts.url || OPENROUTER_CHAT_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
        ...(opts.referer ? { "http-referer": opts.referer } : {}),
        "x-title": opts.title || "Albireo Workspace",
      },
      body: JSON.stringify(plan.body),
      signal: ac.signal,
    });
    if (!res.ok) {
      const raw = await res.text().catch(() => "");
      let msg = `Upstream error (${res.status})`;
      try {
        const j = JSON.parse(raw) as { error?: { message?: string } };
        if (j.error?.message) msg = j.error.message;
      } catch { /* raw text */ }
      // Auth and credit errors would fail the same way on the Lead: report, don't fall back.
      const failure = res.status === 401 || res.status === 402 ? null : `upstream_${res.status}`;
      const ra = Number(res.headers.get("retry-after"));
      const retryAfterMs = Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined;
      return result({ status: res.status, failure, error: msg, ...(retryAfterMs ? { retryAfterMs } : {}) });
    }
    arm(plan.idleTimeoutMs);
    const ct = res.headers.get("content-type") || "";
    if (!res.body || !ct.includes("text/event-stream")) {
      acc.absorbJson(await res.text());
    } else {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (acc.usage.ttftMs === null && value && value.byteLength) acc.usage.ttftMs = Date.now() - t0;
        arm(plan.idleTimeoutMs);
        for (const d of acc.push(dec.decode(value, { stream: true }))) await onDelta(d);
      }
      for (const d of acc.end()) await onDelta(d);
    }
    if (acc.error) return result({ status: res.status, failure: "upstream_error", error: acc.error });
    const calls = acc.toolCalls();
    if (acc.finishReason === "length" && !calls.length) {
      return result({ status: res.status, failure: "output_limit", error: "The model hit its output limit." });
    }
    if (!calls.length && !acc.text.trim()) {
      return result({ status: res.status, failure: "empty_output", error: "The model returned an empty response." });
    }
    return result({ ok: true, status: res.status });
  } catch {
    if (opts.signal?.aborted && !timedOut) return result({ failure: "aborted", error: "Run stopped." });
    return result({
      failure: timedOut ? "sidekick_timeout" : "upstream_unreachable",
      error: timedOut ? "The model stopped responding." : "Could not reach the model provider.",
    });
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * Streaming upstream call with pre-token retries: 429 / 5xx / overloaded / unreachable / header-stall
 * failures are retried (max 3 attempts, jittered backoff, Retry-After honored) only when no delta has
 * been emitted yet, so a retry can never duplicate streamed text or tool calls. Mid-stream failures
 * return immediately with whatever partial text was streamed (the harness persists it).
 */
export async function callLlm(
  fetchImpl: FetchLike,
  apiKey: string,
  plan: LlmCallPlan,
  onDelta: (d: StreamDelta) => void | Promise<void>,
  opts: CallLlmOptions = {},
): Promise<LlmResult> {
  const maxAttempts = Math.max(1, Math.min(3, Math.round(opts.maxAttempts ?? 3)));
  let last: LlmResult | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let emitted = false;
    const wrapped = async (d: StreamDelta) => {
      if (d.text || d.name) emitted = true;
      await onDelta(d);
    };
    last = await callLlmOnce(fetchImpl, apiKey, plan, wrapped, opts);
    if (last.ok || emitted || attempt === maxAttempts - 1 || !isRetryableLlmFailure(last)) return last;
    const proceeded = await retrySleep(llmRetryDelayMs(attempt, last.retryAfterMs, opts.retryBaseMs), opts.signal);
    if (!proceeded) return { ...last, failure: "aborted", error: "Run stopped." };
  }
  return last as LlmResult;
}

/* ====================================================================================
 * 3. Session affinity
 * ==================================================================================== */

export const ESCALATION_REASON_RE = /stumble_escalation|stall_escalation|spin_escalation|unchanged_failure|logic_failure|verification_stuck|user_promote/;

export function nextAffinity(
  prev: SessionAffinity | undefined,
  turn: { role: FusionRole; model: string; promptTokens: number; completionTokens: number; reason: string },
  diagnosisBudget: number,
  now = Date.now(),
): SessionAffinity {
  // An escalation hands the Lead a fresh diagnosis budget; each further Lead turn spends one;
  // the Sidekick taking over clears it.
  const escalated = turn.role === "lead" && ESCALATION_REASON_RE.test(turn.reason);
  let remaining = prev?.leadDiagnosisRemaining ?? 0;
  if (turn.role !== "lead") remaining = 0;
  else if (escalated) remaining = diagnosisBudget;
  else remaining = Math.max(0, remaining - 1);
  return {
    role: turn.role,
    model: turn.model,
    approxTokens: turn.promptTokens + turn.completionTokens,
    warmUntil: now + CACHE_WARM_MS,
    leadDiagnosisRemaining: remaining,
  };
}

/* ====================================================================================
 * 4. Verification-driven routing
 * ==================================================================================== */

export type VerificationOutcome =
  | "clean_pass"
  | "missing_test"
  | "type_error"
  | "collection_error"
  | "assertion_failure"
  | "unchanged_failure"
  | "command_error";

export interface CommandRun {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface Verification {
  outcome: VerificationOutcome;
  signature: string | null;
  failingTail: string;
  summary: string;
}

const TYPE_ERR_RE = /error TS\d{3,5}|error\[E\d{4}\]|: error: |mypy|pyright|SyntaxError|IndentationError|\b\d+ problems? \(\d+ errors?|eslint|tsc\b.*error|Type '.+' is not assignable|cannot find name/i;
const COLLECTION_RE = /ModuleNotFoundError|ImportError|Cannot find module|ERROR collecting|error collecting|Failed to load|No module named|Test suite failed to run|ERR_MODULE_NOT_FOUND/i;
const ASSERT_RE = /AssertionError|AssertionError|assert(ion)? failed|expected .+ (to|but)|Expected:|Received:|not ok \d+|✗|✕|\bFAIL(ED)?\b|\d+ (tests? )?fail(ed|ing|ures?)?\b|panicked at/i;
const MISSING_TEST_RE = /no tests? (found|ran|to run)|0 tests?\b|No test files found|collected 0 items/i;
const CMD_ERR_RE = /command not found|No such file or directory|ENOENT|Permission denied|not recognized as an internal/i;

export function tailLines(text: string, lines = 30, maxChars = 2400): string {
  const t = text.split("\n").slice(-lines).join("\n");
  return t.length > maxChars ? t.slice(t.length - maxChars) : t;
}

/** A stable fingerprint of the failure: the first error-ish lines with numbers and timings removed. */
export function failureSignature(output: string): string | null {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /error|fail|assert|expected|received|panick|✗|✕|not ok/i.test(l) && !/^\s*$/.test(l))
    .slice(0, 4)
    .map((l) => l.replace(/\d+(\.\d+)?\s?(ms|s)\b/g, "#").replace(/0x[0-9a-f]+/gi, "#").replace(/:\d+:\d+/g, ":#:#"));
  return lines.length ? lines.join(" | ").slice(0, 400) : null;
}

export function classifyCommandOutcome(run: CommandRun, prevSignature: string | null = null): Verification {
  const out = `${run.stdout || ""}\n${run.stderr || ""}`;
  const tail = tailLines(out.trim());
  if (run.exitCode === 0 && !run.timedOut) {
    if (MISSING_TEST_RE.test(out) && !/[1-9]\d* (tests? )?pass/i.test(out)) {
      return { outcome: "missing_test", signature: null, failingTail: "", summary: "No tests ran" };
    }
    const passed = out.match(/(\d+)\s+(tests?\s+)?pass(ed|ing)?/i);
    return { outcome: "clean_pass", signature: null, failingTail: "", summary: passed ? `✓ ${passed[1]} passed` : "✓ exit 0" };
  }
  const signature = failureSignature(out) ?? `exit:${run.exitCode}`;
  let outcome: VerificationOutcome;
  if (run.timedOut) outcome = "command_error";
  else if (run.exitCode === 127 || (CMD_ERR_RE.test(out) && !ASSERT_RE.test(out))) outcome = "command_error";
  else if (TYPE_ERR_RE.test(out)) outcome = "type_error";
  else if (COLLECTION_RE.test(out)) outcome = "collection_error";
  else if (ASSERT_RE.test(out)) outcome = "assertion_failure";
  else outcome = "command_error";
  if (prevSignature && signature === prevSignature && outcome !== "command_error") outcome = "unchanged_failure";
  const failed = out.match(/(\d+)\s+(tests?\s+)?fail(ed|ing|ures?)?/i);
  const summary = run.timedOut
    ? "⏱ timed out"
    : failed
      ? `✗ ${failed[1]} failed`
      : `✗ ${outcome.replace(/_/g, " ")} (exit ${run.exitCode})`;
  return { outcome, signature, failingTail: tail, summary };
}

export interface VerificationState {
  /** Failing verification runs in a row, of any kind (resets on clean_pass). */
  consecutiveFailures: number;
  lastSignature: string | null;
  /** Outcome of the previous failing run, and how many failing runs in a row had that same outcome. */
  lastOutcome?: VerificationOutcome | null;
  outcomeStreak?: number;
}

export const EMPTY_VERIFICATION_STATE: VerificationState = { consecutiveFailures: 0, lastSignature: null, lastOutcome: null, outcomeStreak: 0 };

export function updateVerificationState(s: VerificationState, v: Verification): VerificationState {
  if (v.outcome === "clean_pass" || v.outcome === "missing_test") return { ...EMPTY_VERIFICATION_STATE };
  const streak = v.outcome === s.lastOutcome ? (s.outcomeStreak ?? 0) + 1 : 1;
  return { consecutiveFailures: s.consecutiveFailures + 1, lastSignature: v.signature, lastOutcome: v.outcome, outcomeStreak: streak };
}

/** Failing runs in a row, regardless of kind, after which the Sidekick hands back even for mechanical errors. */
const MAX_FAILING_RUNS = 6;

/**
 * Mechanical failures (type / lint / syntax) stay on the Sidekick; a failure that did not change
 * after a fix attempt escalates to the Lead immediately; logic failures escalate after the
 * Sidekick's first fix attempt; tooling problems escalate only when they keep happening.
 * Thresholds count runs of the same outcome, so moving from a type error to a first assertion
 * failure is progress (the Sidekick gets one attempt at the new failure).
 */
export function verificationRoute(v: Verification, s: VerificationState): { escalate: boolean; reason: string } {
  const streak = s.outcomeStreak ?? s.consecutiveFailures;
  if (v.outcome === "unchanged_failure") return { escalate: true, reason: "unchanged_failure" };
  if (v.outcome !== "clean_pass" && v.outcome !== "missing_test" && s.consecutiveFailures >= MAX_FAILING_RUNS) return { escalate: true, reason: "verification_stuck" };
  switch (v.outcome) {
    case "clean_pass":
      return { escalate: false, reason: "verified_pass" };
    case "missing_test":
      return { escalate: false, reason: "missing_test" };
    case "type_error":
      return streak >= 4 ? { escalate: true, reason: "verification_stuck" } : { escalate: false, reason: "mechanical_fix" };
    case "collection_error":
      return streak >= 3 ? { escalate: true, reason: "verification_stuck" } : { escalate: false, reason: "collection_fix" };
    case "assertion_failure":
      return streak >= 2 ? { escalate: true, reason: "logic_failure" } : { escalate: false, reason: "first_failure" };
    case "command_error":
    default:
      return streak >= 3 ? { escalate: true, reason: "verification_stuck" } : { escalate: false, reason: "command_error" };
  }
}

/* ====================================================================================
 * 5. Delegation briefs (Lead → Sidekick) and handoff receipts (Sidekick → Lead)
 * ==================================================================================== */

export interface DelegationBrief {
  goal: string;
  acceptance_criteria: string[];
  target_files: string[];
  constraints: string[];
  verify_command?: string;
}

export type ReceiptStatus = "completed" | "escalated" | "blocked" | "failed" | "cancelled";

export interface HandoffReceipt {
  status: ReceiptStatus;
  summary: string;
  diff_stat: { files: number; added: number; removed: number };
  changed_files: string[];
  test_summary: string;
  failing_tail: string;
  attempts: number;
  reason?: string;
  blocker?: string;
}

const strList = (v: unknown, max = 20): string[] =>
  (Array.isArray(v) ? v : typeof v === "string" && v.trim() ? [v] : [])
    .map((x) => String(x ?? "").trim())
    .filter(Boolean)
    .slice(0, max)
    .map((x) => x.slice(0, 400));

export function normalizeBrief(raw: unknown, fallbackGoal = ""): DelegationBrief {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const goal = String(r.goal || r.brief || fallbackGoal || "").trim().slice(0, 4000);
  const verify = typeof r.verify_command === "string" && r.verify_command.trim() ? r.verify_command.trim().slice(0, 300) : undefined;
  return {
    goal,
    acceptance_criteria: strList(r.acceptance_criteria),
    target_files: strList(r.target_files, 40),
    constraints: strList(r.constraints),
    ...(verify ? { verify_command: verify } : {}),
  };
}

export function briefFromPrompt(prompt: string): DelegationBrief {
  const files = [...new Set((prompt.match(/[\w./-]+\.(ts|tsx|js|jsx|mjs|py|go|rs|html|css|json|md|sql|sh|yml|yaml|toml)\b/g) || []))].slice(0, 20);
  return { goal: prompt.trim().slice(0, 4000), acceptance_criteria: [], target_files: files, constraints: [] };
}

export function renderBrief(b: DelegationBrief): string {
  const list = (xs: string[]) => xs.map((x) => `- ${x}`).join("\n");
  return [
    "<delegation_brief>",
    `Goal: ${b.goal}`,
    b.acceptance_criteria.length ? `Acceptance criteria:\n${list(b.acceptance_criteria)}` : "",
    b.target_files.length ? `Target files:\n${list(b.target_files)}` : "",
    b.constraints.length ? `Constraints:\n${list(b.constraints)}` : "",
    b.verify_command ? `Verify with: ${b.verify_command}` : "",
    "</delegation_brief>",
  ].filter(Boolean).join("\n");
}

export function renderReceipt(r: HandoffReceipt, extra?: { diff?: string }): string {
  const lines = [
    `<handoff_receipt status="${r.status}"${r.reason ? ` reason="${r.reason}"` : ""}>`,
    `Summary: ${r.summary || "(none)"}`,
    `Diff: ${r.diff_stat.files} file(s) +${r.diff_stat.added} -${r.diff_stat.removed}${r.changed_files.length ? ` · ${r.changed_files.slice(0, 20).join(", ")}` : ""}`,
    `Tests: ${r.test_summary || "not run"}`,
    `Attempts: ${r.attempts}`,
  ];
  if (r.blocker) lines.push(`Blocker: ${r.blocker}`);
  if (r.failing_tail) lines.push(`Failing tail:\n${r.failing_tail}`);
  if (extra?.diff) lines.push(`Diff for sign-off:\n${extra.diff.slice(0, 12_000)}`);
  lines.push("</handoff_receipt>");
  return lines.join("\n");
}

/* ====================================================================================
 * 6. Boundary-safe compaction
 * ==================================================================================== */

export const COMPACT_STUB = "[earlier tool output compacted to save context; call the tool again if you need it]";

export function contextChars(messages: ChatMessage[]): number {
  let n = 0;
  for (const m of messages) {
    n += typeof m.content === "string" ? m.content.length : m.content ? JSON.stringify(m.content).length : 0;
    if (m.tool_calls) n += JSON.stringify(m.tool_calls).length;
  }
  return n;
}

/**
 * Returns a compacted copy when the context outgrows `budgetChars`, never mutating the input. It
 * compacts the oldest tool outputs down to a low watermark (`targetChars`, default 55% of budget),
 * so compaction happens rarely and the new prefix then stays byte-stable (cache-warm) for many
 * turns, instead of trimming one message per turn and invalidating the cache every step. The last
 * `keepRecent` messages and tool_call/tool pairing are never touched.
 */
/**
 * Drops oldest turns so only the last `keepRecent` messages remain, cutting at a user-message
 * boundary so assistant/tool_call ↔ tool pairing is never orphaned. Returns the input unchanged
 * when no safe boundary exists (all body is one tool chain). Never mutates the input array's items.
 */
export function truncateOldestTurns(messages: ChatMessage[], keepRecent = 8): ChatMessage[] {
  if (!messages.length || messages.length <= keepRecent) return messages;
  let cut = messages.length - keepRecent;
  while (cut < messages.length && messages[cut].role !== "user") cut++;
  if (cut >= messages.length) return messages;
  return messages.slice(cut);
}

export function compactContext(
  messages: ChatMessage[],
  opts: { budgetChars: number; targetChars?: number; keepRecent?: number },
): { messages: ChatMessage[]; compacted: number } {
  let total = contextChars(messages);
  if (total <= opts.budgetChars) return { messages, compacted: 0 };
  const target = opts.targetChars ?? Math.floor(opts.budgetChars * 0.55);
  const keepRecent = opts.keepRecent ?? 12;
  const out = messages.slice();
  let compacted = 0;
  for (let i = 0; i < out.length - keepRecent && total > target; i++) {
    const m = out[i];
    if (m.role !== "tool" || typeof m.content !== "string" || m.content === COMPACT_STUB) continue;
    total -= m.content.length - COMPACT_STUB.length;
    out[i] = { ...m, content: COMPACT_STUB };
    compacted++;
  }
  return { messages: out, compacted };
}

/* ====================================================================================
 * 7. Spend cap
 * ==================================================================================== */

export class SpendGuard {
  constructor(public capUsd: number | null = null, public spentUsd = 0) {}
  add(usd: number | null | undefined) {
    if (typeof usd === "number" && Number.isFinite(usd) && usd > 0) this.spentUsd += usd;
  }
  get exceeded(): boolean {
    return this.capUsd !== null && this.capUsd > 0 && this.spentUsd >= this.capUsd;
  }
  /** "Approve & Continue": raise the cap by `addUsd` (default: the original cap again). */
  approve(addUsd?: number) {
    if (this.capUsd === null) return;
    const step = addUsd && addUsd > 0 ? addUsd : Math.max(this.capUsd, 0.5);
    this.capUsd = Math.max(this.capUsd, this.spentUsd) + step;
  }
  setCap(capUsd: number | null) {
    this.capUsd = capUsd !== null && Number.isFinite(capUsd) && capUsd > 0 ? capUsd : null;
  }
}

/* ====================================================================================
 * 8. Parallel read-only tool execution
 * ==================================================================================== */

export const READ_ONLY_TOOLS = new Set(["read_file", "rg_search", "list_files", "glob_files", "git_status", "git_diff"]);

/** Groups consecutive read-only calls so they run with Promise.all; everything else runs in order. */
export function planToolBatches<T extends { function: { name: string } }>(calls: T[]): Array<{ parallel: boolean; calls: T[] }> {
  const out: Array<{ parallel: boolean; calls: T[] }> = [];
  for (const c of calls) {
    const ro = READ_ONLY_TOOLS.has(c.function.name);
    const last = out[out.length - 1];
    if (ro && last?.parallel) last.calls.push(c);
    else out.push({ parallel: ro, calls: [c] });
  }
  return out;
}
