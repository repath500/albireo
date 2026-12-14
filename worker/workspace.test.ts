import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sidekickPolicy } from "./catalog";
import { decideRoute } from "./gateway";
import { handleWorkspace, importGitHubRepoDetailed, isLockfilePath, trimOldToolOutput } from "./workspace";
import { PAID_PLANS, PLAN_ALLOWANCE_USD, planAllowanceUsd } from "./plans";
import {
  buildReplayHistory, capReplayHistory, loadTask, prepareRun, summarizeOlderHistory, workspaceSummary,
} from "./workspace/runtime";
import {
  buildLlmRequest, callLlm, ChatStreamAccumulator, classifyCommandOutcome, compactContext, COMPACT_STUB, effectiveEffort, EMPTY_VERIFICATION_STATE, isContextLengthFailure, isRetryableLlmFailure, nextAffinity,
  normalizeBrief, planToolBatches, renderReceipt, rollingBreakpointIndexes, SpendGuard, truncateOldestTurns, updateVerificationState, verificationRoute,
  type ChatMessage, type LlmCallPlan, type LlmResult, type StreamDelta,
} from "./workspace/fusion";
import { createPullRequestHostSide } from "./workspace/github";
import { applyControl, CORE_EDIT, createSession, runHarness, systemPrompt, toolset, TOOL_DEFS, type HarnessDeps, type HarnessOptions, type StoredMessage } from "./workspace/harness";
import {
  connectEnvelope, DaytonaSandbox, E2BSandbox, ensureRuntimeWithFallback, globToRegExp, httpOrbitTransport, memoryFileStore, NO_SHELL_MESSAGE,
  OrbitSandbox, parseConnectFrames, resolveRuntimeKind, ShellSandbox, unifiedDiff, VirtualSandbox, type ExecOptions, type ExecResult, type SandboxRuntime,
} from "./workspace/sandbox";
import { memoryEventLog, WorkspaceSessionCore } from "./workspace/session";
import { roleRouting, RunControl, SubagentManager } from "./workspace/subagents";
import { autoTitle, chatSystemPrompt, createChatSession, runChat, type ChatDeps, type ChatOptions } from "./workspace/chat";
import { assertPublicUrl, createSearchClient, parseDuckDuckGoHtml, UnsafeUrlError, type SearchClient, type SearchResult } from "./workspace/search";
import type { ToolDef } from "./workspace/fusion";
import { emptyUsage } from "./telemetry";

/* ====================================================================================
 * Helpers
 * ==================================================================================== */

const VEGA = { id: "albireo/vega", lead: "anthropic/claude-sonnet-5.5", sidekick: "qwen/qwen4-35b-a3b" };
const ALTAIR = { id: "albireo/altair", lead: "z-ai/glm-5.4", sidekick: "particle-ai/particle-1" };

const tc = (name: string, args: Record<string, unknown>, id = `call_${name}_${Math.random().toString(36).slice(2, 8)}`) => ({
  id, type: "function" as const, function: { name, arguments: JSON.stringify(args) },
});

function llmOk(over: Partial<LlmResult> = {}): LlmResult {
  const usage = { ...emptyUsage(), promptTokens: 1000, completionTokens: 100, cachedTokens: 600, costUsd: null };
  return { ok: true, status: 200, failure: null, error: null, text: "", reasoning: "", toolCalls: [], usage, finishReason: "stop", ms: 5, ttftMs: 2, ...over };
}

type Responder = (plan: LlmCallPlan, n: number) => Partial<LlmResult> | LlmResult;

function scriptedLlm(script: Responder[]) {
  const calls: LlmCallPlan[] = [];
  const fn = async (plan: LlmCallPlan, onDelta: (d: StreamDelta) => void | Promise<void>): Promise<LlmResult> => {
    calls.push(plan);
    const r = script[calls.length - 1];
    if (!r) throw new Error(`LLM called ${calls.length} times; script has ${script.length}`);
    const out = r(plan, calls.length - 1);
    const res = "ok" in out && typeof out.ok === "boolean" && "usage" in out ? (out as LlmResult) : llmOk(out);
    if (res.text) await onDelta({ kind: "text", text: res.text });
    return res;
  };
  return { fn, calls };
}

function mkDeps(over: Partial<HarnessDeps> & { llm: HarnessDeps["llm"]; sandbox: SandboxRuntime }) {
  const records: StoredMessage[] = [];
  const events: Array<Record<string, unknown>> = [];
  const deps: HarnessDeps = {
    emit: (ev) => { events.push(ev); },
    record: async (m) => {
      const row: StoredMessage = { id: String(records.length), kind: m.kind, role: m.role, model: m.model, reason: m.reason, content: m.content, metaJson: m.meta ? JSON.stringify(m.meta) : null, createdAt: new Date().toISOString() };
      records.push(row);
      return row;
    },
    control: new RunControl(),
    spend: new SpendGuard(null),
    pauseWaitMs: 2_000,
    ...over,
  };
  return { deps, records, events };
}

function opts(over: Partial<HarnessOptions> = {}): HarnessOptions {
  return {
    prompt: "Fix the typo in README.md", history: [], workspaceContext: "Files:\nREADME.md", pair: VEGA, effort: "medium", dial: "balanced",
    tools: null, start: "auto", mode: "session", depth: 0, subagentId: null, signOff: false, policy: "single", ...over,
  };
}

const vsb = (files: Record<string, string>) => new VirtualSandbox(memoryFileStore(Object.entries(files).map(([path, content]) => ({ path, content }))));

/** A ShellSandbox that runs real bash + git in a temp dir (contract test for the VM adapters). */
class LocalShellSandbox extends ShellSandbox {
  readonly kind = "e2b" as const;
  readonly label = "Local test VM";
  readonly capabilities = { shell: true, git: true, worktrees: true, preview: "port" as const, persistent: true, pause: false };
  protected readonly root: string;
  commands: string[] = [];
  constructor(public tmp: string) {
    super();
    this.root = `'${tmp}'`;
  }
  async ensure() {}
  protected async rawExec(command: string, timeoutMs: number): Promise<ExecResult> {
    this.commands.push(command);
    const t0 = Date.now();
    const r = spawnSync("bash", ["-c", command], { encoding: "utf8", timeout: timeoutMs, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: this.tmp } });
    return { exitCode: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "", durationMs: Date.now() - t0, timedOut: Boolean(r.error) };
  }
  async previewUrl(port = 3000) { return `http://localhost:${port}`; }
  async pause() {}
}

/** A fake VM whose commands are answered by a function (for verification-routing tests). */
class FakeVm extends VirtualSandbox {
  readonly capabilities = { shell: true, git: false, worktrees: true, preview: "port" as const, persistent: true, pause: false };
  constructor(files: Record<string, string>, private readonly onExec: (cmd: string) => Partial<ExecResult>) {
    super(memoryFileStore(Object.entries(files).map(([path, content]) => ({ path, content }))));
  }
  async exec(cmd: string): Promise<ExecResult> {
    return { exitCode: 0, stdout: "", stderr: "", durationMs: 3, timedOut: false, ...this.onExec(cmd) };
  }
}

/* ====================================================================================
 * Legacy helper (kept exported)
 * ==================================================================================== */

test("trimOldToolOutput leaves small conversations alone", () => {
  const msgs = [{ role: "system", content: "sys" }, { role: "tool", content: "x".repeat(100) }];
  assert.equal(trimOldToolOutput(msgs, 1000, 0), 0);
  assert.equal(msgs[1].content.length, 100);
});

test("trimOldToolOutput trims the oldest tool output first and keeps recent messages", () => {
  const msgs: Array<Record<string, unknown>> = [{ role: "system", content: "sys" }];
  for (let i = 0; i < 10; i++) {
    msgs.push({ role: "assistant", content: null, tool_calls: [{ id: String(i) }] });
    msgs.push({ role: "tool", content: `out${i}:` + "y".repeat(1000) });
  }
  const trimmed = trimOldToolOutput(msgs, 6000, 4);
  assert.ok(trimmed > 0);
  assert.match(String(msgs[2].content), /trimmed/);
  assert.match(String(msgs[msgs.length - 1].content), /^out9:/);
  assert.match(String(msgs[msgs.length - 3].content), /^out8:/);
  const total = msgs.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);
  assert.ok(total <= 6000 + 2000, `total ${total}`);
});

/* ====================================================================================
 * 1. Fusion request parity
 * ==================================================================================== */

test("effectiveEffort steps down Particle-1 and Inkling-2-Mini Sidekicks to low unless High was chosen", () => {
  assert.equal(effectiveEffort("sidekick", "particle-ai/particle-1", "medium"), "low");
  assert.equal(effectiveEffort("sidekick", "thinkingmachines/inkling-2-mini", "medium"), "low");
  assert.equal(effectiveEffort("sidekick", "particle-ai/particle-1", "high"), "high");
  assert.equal(effectiveEffort("sidekick", "qwen/qwen4-35b-a3b", "medium"), "medium");
  assert.equal(effectiveEffort("lead", "particle-ai/particle-1", "medium"), "medium");
});

test("buildLlmRequest sends reasoning effort, streaming, usage and Sidekick policy (provider, caps, timeouts)", () => {
  const side = buildLlmRequest({ role: "sidekick", model: "particle-ai/particle-1", requestedEffort: "medium", system: "S", tools: [], messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(side.body.reasoning, { effort: "low" });
  assert.equal(side.body.stream, true);
  assert.deepEqual(side.body.usage, { include: true });
  assert.deepEqual(side.body.provider, sidekickPolicy("particle-ai/particle-1").provider);
  assert.equal(side.body.max_tokens, 16384);
  assert.equal(side.headerTimeoutMs, 15_000);

  const inkling = buildLlmRequest({ role: "sidekick", model: "thinkingmachines/inkling-2-mini", requestedEffort: "medium", system: "S", tools: [], messages: [{ role: "user", content: "x" }] });
  assert.equal(inkling.idleTimeoutMs, 60_000);
  assert.deepEqual(inkling.body.provider, { sort: "throughput", allow_fallbacks: true });

  const qwen = buildLlmRequest({ role: "sidekick", model: "qwen/qwen4-35b-a3b", requestedEffort: "medium", system: "S", tools: [], messages: [{ role: "user", content: "x" }] });
  assert.deepEqual((qwen.body.provider as Record<string, unknown>).ignore, ["morph", "akashml"]);

  const lead = buildLlmRequest({ role: "lead", model: "z-ai/glm-5.4", requestedEffort: "high", system: "S", tools: [], messages: [{ role: "user", content: "x" }] });
  assert.deepEqual(lead.body.reasoning, { effort: "high" });
  assert.deepEqual(lead.body.provider, { sort: "throughput", allow_fallbacks: true });
});

test("explicit cache_control: system, last tool and rolling prefix for Anthropic; none for uncacheable models", () => {
  const tools = toolset(["read_file", "edit_file"]);
  const messages: ChatMessage[] = [
    { role: "user", content: "<workspace_context>\nx\n</workspace_context>" },
    { role: "user", content: "do it" },
    { role: "assistant", content: null, tool_calls: [tc("read_file", { path: "a" }, "c1")] },
    { role: "tool", tool_call_id: "c1", content: "file a" },
  ];
  const a = buildLlmRequest({ role: "lead", model: "anthropic/claude-sonnet-5.5", requestedEffort: "medium", system: "SYS", tools, messages });
  const msgs = a.body.messages as ChatMessage[];
  assert.deepEqual(msgs[0].content, [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
  const tl = a.body.tools as Array<Record<string, unknown>>;
  assert.deepEqual(tl[tl.length - 1].cache_control, { type: "ephemeral" });
  assert.equal(tl[0].cache_control, undefined);
  const marked = JSON.stringify(a.body).split('"cache_control"').length - 1;
  assert.ok(marked <= 4, `≤ 4 breakpoints (got ${marked})`);
  assert.equal(a.cacheBreakpoints, marked);
  assert.deepEqual(rollingBreakpointIndexes(messages), [1, 3]);
  // the newest message and the previous request's tail are marked
  assert.match(JSON.stringify(msgs[4].content), /cache_control/);
  assert.match(JSON.stringify(msgs[2].content), /cache_control/);

  const g = buildLlmRequest({ role: "lead", model: "google/gemini-4-neon", requestedEffort: "medium", system: "SYS", tools, messages });
  assert.equal((g.body.tools as Array<Record<string, unknown>>).some((t) => t.cache_control), false, "Gemini: no tool markers");
  assert.match(JSON.stringify((g.body.messages as ChatMessage[])[0]), /cache_control/);

  const q = buildLlmRequest({ role: "sidekick", model: "qwen/qwen4-35b-a3b", requestedEffort: "medium", system: "SYS", tools, messages });
  assert.equal(JSON.stringify(q.body).includes("cache_control"), false);
  assert.equal((q.body.messages as ChatMessage[])[0].content, "SYS");
});

test("prefix stability: system prompt and tools serialise byte-identically across turns; the stored context is never mutated", () => {
  const tools = toolset([...Object.keys(TOOL_DEFS)]);
  const sys = systemPrompt({ agent: "lead", shell: true, policy: "auto", canDelegate: true });
  assert.equal(sys, systemPrompt({ agent: "lead", shell: true, policy: "auto", canDelegate: true }));
  assert.doesNotMatch(sys, /README|index\.html|\.ts\b/, "no dynamic file list in the system prompt");
  const ctx: ChatMessage[] = [{ role: "user", content: "<workspace_context>\nREADME.md\n</workspace_context>" }, { role: "user", content: "task" }];
  const snapshot = JSON.stringify(ctx);
  const r1 = buildLlmRequest({ role: "lead", model: "anthropic/claude-opus-5.5", requestedEffort: "medium", system: sys, tools, messages: ctx });
  ctx.push({ role: "assistant", content: "reading", tool_calls: [tc("read_file", { path: "README.md" }, "c1")] }, { role: "tool", tool_call_id: "c1", content: "hello" });
  const r2 = buildLlmRequest({ role: "lead", model: "anthropic/claude-opus-5.5", requestedEffort: "medium", system: sys, tools, messages: ctx });
  assert.equal(JSON.stringify(ctx.slice(0, 2)), snapshot, "context not mutated by marker injection");
  const m1 = r1.body.messages as ChatMessage[];
  const m2 = r2.body.messages as ChatMessage[];
  assert.equal(JSON.stringify(m1[0]), JSON.stringify(m2[0]), "system bytes identical");
  assert.equal(JSON.stringify(r1.body.tools), JSON.stringify(r2.body.tools), "tool bytes identical");
  const strip = (m: unknown) => JSON.stringify(m).replace(/,"cache_control":\{"type":"ephemeral"\}/g, "");
  for (let i = 1; i < m1.length; i++) assert.equal(strip(m1[i]), strip(m2[i]), `message ${i} content identical`);
  // tools are listed in a fixed order regardless of request order
  assert.deepEqual(toolset(["edit_file", "read_file"]).map((t) => t.function.name), ["read_file", "edit_file"]);
});

test("SessionAffinity: escalation grants a Lead diagnosis budget, Lead turns spend it, Sidekick turns clear it", () => {
  const a1 = nextAffinity(undefined, { role: "lead", model: "L", promptTokens: 100, completionTokens: 10, reason: "stumble_escalation" }, 2, 1000);
  assert.equal(a1.leadDiagnosisRemaining, 2);
  assert.equal(a1.approxTokens, 110);
  assert.equal(a1.warmUntil, 1000 + 5 * 60_000);
  const a2 = nextAffinity(a1, { role: "lead", model: "L", promptTokens: 1, completionTokens: 1, reason: "lead_diagnosis" }, 2);
  assert.equal(a2.leadDiagnosisRemaining, 1);
  const a3 = nextAffinity(a2, { role: "sidekick", model: "S", promptTokens: 1, completionTokens: 1, reason: "tool_continuation" }, 2);
  assert.equal(a3.leadDiagnosisRemaining, 0);
  assert.equal(a3.role, "sidekick");
});

test("harness passes SessionAffinity (prevSess) to decideRoute on every Sidekick step", async () => {
  const seen: unknown[] = [];
  const route: typeof decideRoute = (m, p, e, d, prev) => { seen.push(prev); return decideRoute(m, p, e, d, prev); };
  const llm = scriptedLlm([
    () => ({ toolCalls: [tc("read_file", { path: "README.md" })] }),
    () => ({ toolCalls: [tc("edit_file", { path: "README.md", old_str: "teh", new_str: "the" })] }),
    () => ({ text: "Fixed the typo." }),
  ]);
  const { deps } = mkDeps({ llm: llm.fn, sandbox: vsb({ "README.md": "teh readme" }), route });
  const r = await runHarness(opts(), deps);
  assert.equal(r.status, "completed");
  assert.equal(seen[0], undefined, "first (boundary) decision has no history");
  const later = seen.slice(1) as Array<{ role: string; model: string } | undefined>;
  assert.ok(later.length >= 2);
  for (const p of later) assert.equal(p?.role, "sidekick");
  assert.equal(later[0]?.model, VEGA.sidekick);
});

/* ====================================================================================
 * 2. Streaming
 * ==================================================================================== */

test("ChatStreamAccumulator parses text, reasoning, split tool-call deltas, usage and keep-alives", () => {
  const acc = new ChatStreamAccumulator();
  const deltas: StreamDelta[] = [];
  const chunks = [
    ": OPENROUTER PROCESSING\n\n",
    'data: {"id":"gen-1","provider":"Alibaba","choices":[{"delta":{"reasoning":"think "}}]}\n',
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n',
    // one SSE line split across two network chunks (line buffering)
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_',
    'file","arguments":""}}]}}]}\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":"}}]}}]}\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]}}]}\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1200,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":900},"cost":0.0012}}\n',
    "data: [DONE]\n",
  ];
  for (const c of chunks) deltas.push(...acc.push(c));
  deltas.push(...acc.end());
  assert.equal(acc.text, "Hello");
  assert.equal(acc.reasoning, "think ");
  assert.deepEqual(acc.toolCalls(), [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }]);
  assert.equal(acc.finishReason, "tool_calls");
  assert.equal(acc.usage.promptTokens, 1200);
  assert.equal(acc.usage.cachedTokens, 900);
  assert.equal(acc.usage.costUsd, 0.0012);
  assert.equal(acc.usage.provider, "Alibaba");
  assert.deepEqual(deltas.filter((d) => d.kind === "text").map((d) => d.text), ["Hel", "lo"]);
});

function sseResponse(lines: string[], delayMs = 0) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    async start(c) {
      for (const l of lines) {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        c.enqueue(enc.encode(l));
      }
      c.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("callLlm streams deltas, classifies failures, and enforces the Sidekick header deadline", async () => {
  const plan = buildLlmRequest({ role: "sidekick", model: "qwen/qwen4-35b-a3b", requestedEffort: "medium", system: "S", tools: [], messages: [{ role: "user", content: "x" }] });
  let sent: Record<string, unknown> | null = null;
  const got: string[] = [];
  const ok = await callLlm(async (_u, init) => {
    sent = JSON.parse(String(init?.body));
    return sseResponse(['data: {"choices":[{"delta":{"content":"Hi"}}]}\n', 'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n']);
  }, "key", plan, (d) => { got.push(d.text); });
  assert.equal(ok.ok, true);
  assert.equal(ok.text, "Hi");
  assert.deepEqual(got, ["Hi"]);
  assert.equal(sent!.stream, true);
  assert.deepEqual(sent!.reasoning, { effort: "medium" });

  const e500 = await callLlm(async () => new Response('{"error":{"message":"overloaded"}}', { status: 503 }), "k", plan, () => {});
  assert.equal(e500.failure, "upstream_503");
  assert.equal(e500.error, "overloaded");
  const e402 = await callLlm(async () => new Response('{"error":{"message":"no credits"}}', { status: 402 }), "k", plan, () => {});
  assert.equal(e402.failure, null, "credit errors are not retried on the Lead");
  const empty = await callLlm(async () => sseResponse(['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n']), "k", plan, () => {});
  assert.equal(empty.failure, "empty_output");

  const fast = { ...plan, headerTimeoutMs: 20 };
  const stalled = await callLlm((_u, init) => new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted")))), "k", fast, () => {});
  assert.equal(stalled.failure, "sidekick_timeout");
});

/* ====================================================================================
 * 3. Verification-driven routing
 * ==================================================================================== */

test("classifyCommandOutcome distinguishes pass, type, collection, assertion, command errors and unchanged failures", () => {
  const run = (exitCode: number, stdout: string) => ({ command: "npm test", exitCode, stdout, stderr: "" });
  assert.equal(classifyCommandOutcome(run(0, "# pass 12\n# fail 0")).outcome, "clean_pass");
  assert.equal(classifyCommandOutcome(run(0, "No tests found")).outcome, "missing_test");
  assert.equal(classifyCommandOutcome(run(2, "src/a.ts(3,1): error TS2322: Type 'string' is not assignable")).outcome, "type_error");
  assert.equal(classifyCommandOutcome(run(1, "Error: Cannot find module './retry'")).outcome, "collection_error");
  assert.equal(classifyCommandOutcome(run(1, "AssertionError: expected 3 to equal 4\n1 failed")).outcome, "assertion_failure");
  assert.equal(classifyCommandOutcome(run(127, "bash: jest: command not found")).outcome, "command_error");
  const first = classifyCommandOutcome(run(1, "AssertionError: expected 3 to equal 4 (12ms)"));
  const again = classifyCommandOutcome(run(1, "AssertionError: expected 3 to equal 4 (15ms)"), first.signature);
  assert.equal(again.outcome, "unchanged_failure", "same failure modulo timings");
  assert.match(again.failingTail, /AssertionError/);
});

test("verificationRoute keeps mechanical fixes on the Sidekick and escalates unchanged or repeated logic failures", () => {
  const s0 = { ...EMPTY_VERIFICATION_STATE };
  const te = classifyCommandOutcome({ command: "tsc", exitCode: 2, stdout: "error TS2304: Cannot find name 'x'", stderr: "" });
  assert.equal(verificationRoute(te, updateVerificationState(s0, te)).escalate, false);
  const af = classifyCommandOutcome({ command: "npm test", exitCode: 1, stdout: "AssertionError: a", stderr: "" });
  const s1 = updateVerificationState(s0, af);
  assert.equal(verificationRoute(af, s1).escalate, false, "first logic failure: Sidekick gets one fix attempt");
  const af2 = classifyCommandOutcome({ command: "npm test", exitCode: 1, stdout: "AssertionError: b", stderr: "" }, s1.lastSignature);
  assert.deepEqual(verificationRoute(af2, updateVerificationState(s1, af2)), { escalate: true, reason: "logic_failure" });
  const un = classifyCommandOutcome({ command: "npm test", exitCode: 1, stdout: "AssertionError: a", stderr: "" }, s1.lastSignature);
  assert.deepEqual(verificationRoute(un, updateVerificationState(s1, un)), { escalate: true, reason: "unchanged_failure" });
  const pass = classifyCommandOutcome({ command: "npm test", exitCode: 0, stdout: "3 passed", stderr: "" });
  assert.deepEqual(updateVerificationState(s1, pass), s0);
  // a type error followed by a first assertion failure is progress: the Sidekick gets an attempt at the new failure
  const afterType = updateVerificationState(updateVerificationState(s0, te), af);
  assert.equal(afterType.consecutiveFailures, 2);
  assert.equal(verificationRoute(af, afterType).escalate, false);
  // repeated mechanical errors stay on the Sidekick until the streak is long
  let s = s0;
  for (let i = 0; i < 3; i++) s = updateVerificationState(s, { ...te, signature: `sig${i}` });
  assert.equal(verificationRoute(te, s).escalate, false);
  s = updateVerificationState(s, { ...te, signature: "sig4" });
  assert.deepEqual(verificationRoute(te, s), { escalate: true, reason: "verification_stuck" });
});

/* ====================================================================================
 * 4. Dual-context harness
 * ==================================================================================== */

test("boundary Sidekick path: simple prompt runs on the Sidekick only, in its own context, and ends with its answer", async () => {
  const llm = scriptedLlm([
    () => ({ text: "Reading.", toolCalls: [tc("read_file", { path: "README.md" })] }),
    () => ({ toolCalls: [tc("edit_file", { path: "README.md", old_str: "teh", new_str: "the" })] }),
    () => ({ text: "Fixed the typo in README.md." }),
  ]);
  const sb = vsb({ "README.md": "teh readme" });
  const { deps, records, events } = mkDeps({ llm: llm.fn, sandbox: sb });
  const r = await runHarness(opts(), deps);
  assert.equal(r.status, "completed");
  assert.equal(r.finalText, "Fixed the typo in README.md.");
  assert.ok(llm.calls.every((c) => c.role === "sidekick" && c.model === VEGA.sidekick), "Lead never called");
  const first = llm.calls[0].body.messages as ChatMessage[];
  assert.match(JSON.stringify(first[1].content), /<workspace_context>[\s\S]*<delegation_brief>/);
  assert.equal((await sb.readFile("README.md"))!.content, "the readme");
  const final = records.filter((m) => m.kind === "assistant" && !String(m.metaJson).includes('"interim":true'));
  assert.equal(final.length, 1);
  assert.equal(final[0].role, "sidekick");
  assert.ok(events.some((e) => e.type === "delta"));
  assert.equal(r.receipt.changed_files[0], "README.md");
});

test("Lead delegates with a structured brief, the Sidekick works in a separate context, and the Lead gets a compact handoff receipt", async () => {
  const llm = scriptedLlm([
    (p) => { assert.equal(p.role, "lead"); return { text: "Planning.", toolCalls: [tc("delegate_to_sidekick", { goal: "Add retry helper", acceptance_criteria: ["exports retry()"], target_files: ["src/retry.ts"], constraints: ["no deps"], verify_command: "npm test" }, "del1")] }; },
    (p) => {
      assert.equal(p.role, "sidekick");
      const s = JSON.stringify(p.body.messages);
      assert.match(s, /Goal: Add retry helper/);
      assert.match(s, /Acceptance criteria/);
      assert.doesNotMatch(s, /Design the retry architecture/, "the Sidekick context holds the brief, not the Lead's conversation");
      return { toolCalls: [tc("read_file", { path: "src/retry.ts" })] };
    },
    () => ({ toolCalls: [tc("write_file", { path: "src/retry.ts", content: "export function retry() { return 1; }\n" })] }),
    () => ({ toolCalls: [tc("report_to_lead", { status: "completed", summary: "Added retry()." })] }),
    (p) => {
      assert.equal(p.role, "lead");
      const msgs = p.body.messages as ChatMessage[];
      const s = JSON.stringify(msgs);
      assert.match(s, /handoff_receipt status=\\"completed\\"/);
      assert.match(s, /src\/retry\.ts/);
      assert.doesNotMatch(s, /export const old = 0/, "raw Sidekick tool output stays out of the Lead context");
      const last = msgs[msgs.length - 1];
      assert.equal(last.role, "tool");
      assert.equal(last.tool_call_id, "del1");
      return { text: "Done: retry() added." };
    },
  ]);
  const sb = vsb({ "src/retry.ts": "export const old = 0;\n" });
  const { deps, records } = mkDeps({ llm: llm.fn, sandbox: sb });
  const r = await runHarness(opts({ prompt: "Design the retry architecture for webhooks and implement it in src/retry.ts" }), deps);
  assert.equal(r.status, "completed");
  assert.equal(r.finalText, "Done: retry() added.");
  const handoffs = records.filter((m) => m.kind === "handoff").map((m) => JSON.parse(m.metaJson!).direction);
  assert.deepEqual(handoffs, ["lead_to_sidekick", "sidekick_to_lead"]);
  assert.deepEqual(normalizeBrief({ goal: "g", target_files: "a.ts" }).target_files, ["a.ts"]);
});

test("verification-driven routing: a type error stays on the Sidekick; an unchanged test failure escalates to the Lead with the failing tail", async () => {
  let runs = 0;
  const sb = new FakeVm({ "a.ts": "x" }, () => {
    runs++;
    if (runs === 1) return { exitCode: 2, stdout: "a.ts(1,1): error TS2304: Cannot find name 'y'." };
    return { exitCode: 1, stdout: "AssertionError: expected 1 to equal 2\n1 failed" };
  });
  const llm = scriptedLlm([
    () => ({ toolCalls: [tc("run_tests", {})] }), // type error
    (p) => { assert.equal(p.role, "sidekick", "type error stays on the Sidekick"); return { toolCalls: [tc("edit_file", { path: "a.ts", old_str: "x", new_str: "y" })] }; },
    () => ({ toolCalls: [tc("run_tests", {})] }), // assertion
    (p) => { assert.equal(p.role, "sidekick"); return { toolCalls: [tc("edit_file", { path: "a.ts", old_str: "y", new_str: "z" })] }; },
    () => ({ toolCalls: [tc("run_tests", {})] }), // same assertion → unchanged_failure
    (p) => {
      assert.equal(p.role, "lead");
      const s = JSON.stringify(p.body.messages);
      assert.match(s, /status=\\"escalated\\" reason=\\"unchanged_failure\\"/);
      assert.match(s, /AssertionError: expected 1 to equal 2/);
      return { text: "The test expects 2; fixed the logic." };
    },
  ]);
  const { deps, records } = mkDeps({ llm: llm.fn, sandbox: sb });
  const r = await runHarness(opts({ prompt: "Make the tests in a.ts pass" }), deps);
  assert.equal(r.status, "completed");
  const tests = records.filter((m) => m.kind === "tool" && m.metaJson?.includes('"verification"')).map((m) => JSON.parse(m.metaJson!).verification.outcome);
  assert.deepEqual(tests, ["type_error", "assertion_failure", "unchanged_failure"]);
});

test("Lead diff sign-off runs on multi-file Sidekick changes and sees the diff, not the transcript", async () => {
  const llm = scriptedLlm([
    () => ({ toolCalls: [tc("write_file", { path: "a.txt", content: "A2" }), tc("write_file", { path: "b.txt", content: "B2" })] }),
    () => ({ text: "Updated both files." }),
    (p) => {
      assert.equal(p.role, "lead");
      const s = JSON.stringify(p.body.messages);
      assert.match(s, /Diff for sign-off/);
      assert.match(s, /\+A2/);
      return { text: "Reviewed: both edits are correct." };
    },
  ]);
  const { deps } = mkDeps({ llm: llm.fn, sandbox: vsb({ "a.txt": "A", "b.txt": "B" }) });
  const r = await runHarness(opts({ prompt: "Update a.txt and b.txt", signOff: true }), deps);
  assert.equal(r.finalText, "Reviewed: both edits are correct.");
  assert.equal(llm.calls.length, 3);
});

test("a failed Sidekick turn falls back to the Lead on the Sidekick's context", async () => {
  const llm = scriptedLlm([
    () => llmOk({ ok: false, failure: "sidekick_timeout", error: "stalled" }),
    (p) => { assert.equal(p.role, "lead"); assert.equal(p.model, VEGA.lead); assert.match(JSON.stringify(p.body.messages), /delegation_brief/); return { text: "Answered by the Lead." }; },
  ]);
  const { deps, events } = mkDeps({ llm: llm.fn, sandbox: vsb({ "README.md": "x" }) });
  const r = await runHarness(opts(), deps);
  assert.equal(r.status, "completed");
  assert.ok(events.some((e) => e.type === "step" && e.reason === "fallback:sidekick_timeout"));
});

test("parallel read-only tools run concurrently; edits stay sequential", async () => {
  assert.deepEqual(planToolBatches([tc("read_file", {}), tc("rg_search", {}), tc("edit_file", {}), tc("read_file", {})]).map((b) => [b.parallel, b.calls.length]), [[true, 2], [false, 1], [true, 1]]);
  const base = vsb({ "a": "1", "b": "2", "c": "3" });
  let inflight = 0;
  let maxInflight = 0;
  const slow: SandboxRuntime = Object.assign(Object.create(base), {
    readFile: async (p: string, o?: Record<string, unknown>) => {
      inflight++; maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 20));
      inflight--;
      return base.readFile(p, o);
    },
  });
  const llm = scriptedLlm([
    () => ({ toolCalls: [tc("read_file", { path: "a" }), tc("read_file", { path: "b" }), tc("read_file", { path: "c" })] }),
    () => ({ text: "ok" }),
  ]);
  const { deps } = mkDeps({ llm: llm.fn, sandbox: slow });
  await runHarness(opts({ prompt: "read a b c" }), deps);
  assert.equal(maxInflight, 3);
});

test("live control: steer appends guidance to the active context, promote escalates the Sidekick to the Lead", async () => {
  const control = new RunControl();
  const llm = scriptedLlm([
    () => { control.steer("Use the existing helper in lib/http.ts"); return { toolCalls: [tc("read_file", { path: "README.md" })] }; },
    (p) => {
      assert.match(JSON.stringify(p.body.messages), /User steering — apply this now.*lib\/http\.ts/);
      control.requestPromote();
      return { toolCalls: [tc("read_file", { path: "README.md", start_line: 1, end_line: 1 })] };
    },
    (p) => {
      assert.equal(p.role, "lead");
      assert.match(JSON.stringify(p.body.messages), /reason=\\"user_promote\\"/);
      return { text: "Lead took over." };
    },
  ]);
  const { deps, records } = mkDeps({ llm: llm.fn, sandbox: vsb({ "README.md": "x" }), control });
  const r = await runHarness(opts(), deps);
  assert.equal(r.finalText, "Lead took over.");
  assert.ok(records.some((m) => m.kind === "steer"));
});

test("pause blocks before the next model call until resume; cancel stops the run", async () => {
  const control = new RunControl();
  let resumedAt = 0;
  const llm = scriptedLlm([
    () => { control.pause(); setTimeout(() => { resumedAt = Date.now(); control.resume(); }, 30); return { toolCalls: [tc("list_files", {})] }; },
    () => { assert.ok(resumedAt > 0, "second call only after resume"); return { text: "done" }; },
  ]);
  const { deps, events } = mkDeps({ llm: llm.fn, sandbox: vsb({ a: "1" }), control });
  const r = await runHarness(opts({ prompt: "list" }), deps);
  assert.equal(r.status, "completed");
  assert.ok(events.some((e) => e.type === "paused") && events.some((e) => e.type === "resumed"));

  const c2 = new RunControl();
  const llm2 = scriptedLlm([() => { c2.cancel(); return { toolCalls: [tc("list_files", {})] }; }]);
  const { deps: d2 } = mkDeps({ llm: llm2.fn, sandbox: vsb({ a: "1" }), control: c2 });
  assert.equal((await runHarness(opts({ prompt: "list" }), d2)).status, "cancelled");
});

test("spend cap soft-pauses the run; Approve & Continue raises the cap and resumes", async () => {
  const spend = new SpendGuard(0.001);
  const control = new RunControl();
  const costly = () => llmOk({ usage: { ...emptyUsage(), promptTokens: 1000, completionTokens: 10, costUsd: 0.002 } });
  const llm = scriptedLlm([
    () => { setTimeout(() => void applyControl({ action: "approve_spend", usd: 1 }, control, null, spend), 30); return { ...costly(), toolCalls: [tc("list_files", {})] }; },
    () => ({ ...costly(), text: "finished" }),
  ]);
  const { deps, events, records } = mkDeps({ llm: llm.fn, sandbox: vsb({ a: "1" }), spend, control });
  const r = await runHarness(opts({ prompt: "list" }), deps);
  assert.equal(r.status, "completed");
  assert.ok(events.some((e) => e.type === "paused" && e.reason === "spend_cap"));
  assert.ok(records.some((m) => m.kind === "notice" && m.reason === "spend_cap"));
  assert.ok(spend.capUsd! > 1);

  const spend2 = new SpendGuard(0.001);
  const llm2 = scriptedLlm([() => ({ ...costly(), toolCalls: [tc("list_files", {})] })]);
  const { deps: d2 } = mkDeps({ llm: llm2.fn, sandbox: vsb({ a: "1" }), spend: spend2, pauseWaitMs: 50 });
  const r2 = await runHarness(opts({ prompt: "list" }), d2);
  assert.equal(r2.status, "paused");
  assert.match(r2.stopNote || "", /spend cap/);
});

test("Lead-only savings telemetry is computed per turn against the pair's Lead", async () => {
  const reports: Array<{ role: string; saved: number | null; baseline: number | null }> = [];
  const llm = scriptedLlm([() => ({ text: "hi", usage: { ...emptyUsage(), promptTokens: 10_000, completionTokens: 500, cachedTokens: 0, costUsd: null } })]);
  const { deps, records } = mkDeps({ llm: llm.fn, sandbox: vsb({}), onUsage: (u) => { reports.push({ role: u.role, saved: u.telemetry.savedUsd, baseline: u.telemetry.baselineUsd }); } });
  await runHarness(opts({ prompt: "say hi" }), deps);
  assert.equal(reports[0].role, "sidekick");
  // qwen4-35b-a3b vs Sonnet 5.5 at list price: baseline = 10k*2 + 500*10 per 1M
  assert.equal(reports[0].baseline, (10_000 * 2 + 500 * 10) / 1e6);
  assert.ok((reports[0].saved ?? 0) > 0);
  const meta = JSON.parse(records.find((m) => m.kind === "assistant")!.metaJson!);
  assert.equal(typeof meta.savedUsd, "number");
  assert.equal(meta.effort, "medium");
});

test("compactContext compacts to a low watermark without mutating the input or touching recent messages", () => {
  const msgs: ChatMessage[] = [{ role: "user", content: "task" }];
  for (let i = 0; i < 10; i++) {
    msgs.push({ role: "assistant", content: null, tool_calls: [tc("read_file", { i }, `c${i}`)] });
    msgs.push({ role: "tool", tool_call_id: `c${i}`, content: `out${i}` + "z".repeat(1000) });
  }
  const before = JSON.stringify(msgs);
  const { messages, compacted } = compactContext(msgs, { budgetChars: 8000, targetChars: 4000, keepRecent: 4 });
  assert.equal(JSON.stringify(msgs), before, "input untouched");
  assert.ok(compacted >= 5);
  assert.equal(messages[2].content, COMPACT_STUB);
  assert.match(String(messages[messages.length - 1].content), /^out9/);
  assert.equal(compactContext(messages, { budgetChars: 8000 }).compacted, 0, "no churn once under budget (prefix stays stable)");
});

/* ====================================================================================
 * 5. Subagents
 * ==================================================================================== */

test("roleRouting: explorer Sidekick-only, builder Fusion in a worktree, verifier/reviewer fresh Lead, overrides", () => {
  const ex = roleRouting("explorer", VEGA);
  assert.equal(ex.mode, "sidekick_only");
  assert.equal(ex.pair.lead, VEGA.sidekick);
  assert.ok(!ex.tools.includes("edit_file"));
  const b = roleRouting("builder", VEGA);
  assert.equal(b.mode, "fusion");
  assert.equal(b.worktree, true);
  assert.ok(b.tools.includes("edit_file") && b.tools.includes("run_tests"));
  const v = roleRouting("verifier", VEGA);
  assert.equal(v.mode, "lead_fresh");
  assert.equal(v.pair.sidekick, VEGA.lead);
  assert.ok(v.tools.includes("run_tests") && !v.tools.includes("write_file"));
  const rv = roleRouting("reviewer", VEGA, { override: { model: "google/gemini-4-neon" } });
  assert.equal(rv.pair.lead, "google/gemini-4-neon");
  assert.ok(!rv.tools.includes("run_command"));
  assert.equal(roleRouting("builder", VEGA, { override: ALTAIR }).pair.sidekick, ALTAIR.sidekick);
});

test("SubagentManager enforces concurrency, supports pause/steer/promote/kill, and waits for receipts", async () => {
  const gates = new Map<string, () => void>();
  const updates: string[] = [];
  const m = new SubagentManager({
    policy: "auto", maxConcurrency: 1, pair: VEGA,
    onUpdate: (r) => { updates.push(`${r.role}:${r.status}`); },
    runChild: async ({ record, control }) => {
      await new Promise<void>((res) => gates.set(record.id, res));
      const steers = control.takeSteers();
      return { status: control.cancelled ? "cancelled" : "completed", summary: steers.join(",") || "ok", diff_stat: { files: 0, added: 0, removed: 0 }, changed_files: [], test_summary: "", failing_tail: "", attempts: 0 };
    },
  });
  const a = await m.spawn({ role: "explorer", brief: normalizeBrief({ goal: "map" }) });
  const b = await m.spawn({ role: "verifier", brief: normalizeBrief({ goal: "test" }) });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(m.get(a.id)!.status, "running");
  assert.equal(m.get(b.id)!.status, "queued", "second waits for a slot");
  assert.equal(m.steer(a.id, "look in lib/"), true);
  assert.equal(m.promote(a.id), true);
  assert.equal(await m.pause(a.id), true);
  assert.equal(m.get(a.id)!.status, "paused");
  assert.equal(await m.resume(a.id), true);
  gates.get(a.id)!();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(m.get(a.id)!.status, "completed");
  assert.equal(m.get(a.id)!.receipt!.summary, "look in lib/");
  assert.equal(m.get(b.id)!.status, "running");
  assert.equal(await m.kill(b.id), true);
  gates.get(b.id)!();
  const done = await m.wait();
  assert.deepEqual(done.map((r) => r.status), ["completed", "killed"]);
  assert.ok(updates.includes("explorer:paused"));

  const single = new SubagentManager({ policy: "single", maxConcurrency: 2, pair: VEGA, runChild: async () => { throw new Error("no"); } });
  await assert.rejects(single.spawn({ role: "builder", brief: normalizeBrief({ goal: "x" }) }), /policy: Single/);
});

test("session: the Lead spawns an explorer and a builder (worktree), waits, and the builder's edits merge back", async () => {
  const sb = vsb({ "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" });
  const models: string[] = [];
  const llm = async (plan: LlmCallPlan, onDelta: (d: StreamDelta) => void): Promise<LlmResult> => {
    models.push(`${plan.role}:${plan.model}`);
    const msgs = JSON.stringify(plan.body.messages);
    const sys = String(((plan.body.messages as ChatMessage[])[0].content as Array<{ text: string }> | string) instanceof Array ? ((plan.body.messages as ChatMessage[])[0].content as Array<{ text: string }>)[0].text : (plan.body.messages as ChatMessage[])[0].content);
    void onDelta;
    if (sys.startsWith("You are an Explorer")) {
      return msgs.includes("rg_search") || msgs.includes('"role":"tool"') ? llmOk({ toolCalls: [tc("report_to_lead", { status: "completed", summary: "b is in src/b.ts:1" })] }) : llmOk({ toolCalls: [tc("rg_search", { query: "b" })] });
    }
    if (msgs.includes("Goal: bump b")) {
      // builder (Fusion, starts on its Sidekick inside its worktree)
      if (!msgs.includes("OK: edited")) return llmOk({ toolCalls: [tc("edit_file", { path: "src/b.ts", old_str: "b = 1", new_str: "b = 2" })] });
      return llmOk({ toolCalls: [tc("report_to_lead", { status: "completed", summary: "b bumped" })] });
    }
    // top-level Lead
    if (!msgs.includes("spawn_subagent\",\"arguments")) {
      return llmOk({ toolCalls: [tc("spawn_subagent", { role: "explorer", brief: "find b" }), tc("spawn_subagent", { role: "builder", brief: "bump b", target_files: ["src/b.ts"] })] });
    }
    if (!msgs.includes("wait_subagents\",\"arguments")) return llmOk({ toolCalls: [tc("wait_subagents", {})] });
    assert.match(msgs, /explorer [0-9a-f]{8} — completed/);
    assert.match(msgs, /builder [0-9a-f]{8} — completed \(merged\)/);
    return llmOk({ text: "Both subagents finished; b is 2." });
  };
  const records: StoredMessage[] = [];
  const persisted: string[] = [];
  const session = createSession(
    { prompt: "Design a plan: map where b lives and bump it in parallel", history: [], workspaceContext: "src/a.ts\nsrc/b.ts", pair: VEGA, effort: "medium", dial: "balanced", signOff: false, policy: "auto", maxConcurrency: 2, persistSubagent: (r) => { persisted.push(`${r.role}:${r.status}`); } },
    {
      llm, sandbox: sb, spend: new SpendGuard(null),
      emit: () => {},
      record: async (m) => { const row = { id: String(records.length), kind: m.kind, role: m.role, model: m.model, reason: m.reason, content: m.content, metaJson: m.meta ? JSON.stringify(m.meta) : null, createdAt: "" }; records.push(row); return row; },
    },
  );
  const r = await session.run();
  assert.equal(r.status, "completed");
  assert.equal(r.finalText, "Both subagents finished; b is 2.");
  assert.equal((await sb.readFile("src/b.ts"))!.content, "export const b = 2;\n", "builder worktree merged into the main tree");
  const subs = session.subagents.list();
  assert.deepEqual(subs.map((s) => [s.role, s.status, s.routing]), [["explorer", "completed", "sidekick_only"], ["builder", "completed", "fusion"]]);
  assert.ok(subs[1].worktree, "builder ran in a worktree");
  assert.ok(models.filter((x) => x.startsWith("sidekick:")).every((x) => x.endsWith(VEGA.sidekick)));
  assert.ok(records.some((m) => m.metaJson?.includes(`"subagentId":"${subs[0].id}"`)), "subagent transcript is tagged");
  assert.ok(persisted.includes("builder:completed"));
});

test("applyControl routes subagent-scoped kill and session-wide pause/resume/spend/concurrency", async () => {
  const control = new RunControl();
  const spend = new SpendGuard(1);
  let discarded = "";
  const m = new SubagentManager({
    policy: "parallel", maxConcurrency: 2, pair: VEGA,
    createWorktree: async (n) => ({ worktree: n, branch: `albireo/${n}` }),
    discardWorktree: async (w) => { discarded = w; },
    runChild: ({ control: c }) => new Promise((res) => { const t = setInterval(() => { if (c.cancelled) { clearInterval(t); res({ status: "cancelled", summary: "", diff_stat: { files: 0, added: 0, removed: 0 }, changed_files: [], test_summary: "", failing_tail: "", attempts: 0 }); } }, 2); }),
  });
  const s = await m.spawn({ role: "builder", brief: normalizeBrief({ goal: "x" }) });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await applyControl({ action: "pause" }, control, m, spend), true);
  assert.equal(control.paused, true);
  assert.equal(m.get(s.id)!.status, "paused");
  await applyControl({ action: "resume" }, control, m, spend);
  assert.equal(m.get(s.id)!.status, "running");
  await applyControl({ action: "set_spend_cap", usd: 5 }, control, m, spend);
  assert.equal(spend.capUsd, 5);
  await applyControl({ action: "set_concurrency", maxConcurrency: 9 }, control, m, spend);
  assert.equal(m.maxConcurrency, 6, "clamped");
  assert.equal(await applyControl({ action: "kill", subagentId: s.id }, control, m, spend), true);
  await m.wait([s.id], 1000);
  assert.equal(m.get(s.id)!.status, "killed");
  assert.match(discarded, /^sub-builder-/);
});

/* ====================================================================================
 * 6. SandboxRuntime adapters
 * ==================================================================================== */

test("VirtualSandbox: ranged reads, glob, search, diffs, revert, no shell, and isolated overlay worktrees with conflict detection", async () => {
  const sb = vsb({ "src/a.ts": "l1\nl2\nl3\nl4", "README.md": "hello", "docs/x.md": "Hello world" });
  assert.deepEqual(await sb.readFile("src/a.ts", { startLine: 2, endLine: 3 }), { content: "l2\nl3", totalLines: 4 });
  assert.deepEqual(await sb.listFiles({ glob: "*.md" }), ["README.md", "docs/x.md"]);
  assert.deepEqual(await sb.listFiles({ glob: "src/**/*.ts" }), ["src/a.ts"]);
  assert.deepEqual(await sb.search("hello", { glob: "docs/**" }), ["docs/x.md:1: Hello world"]);
  assert.deepEqual(await sb.search("^l[23]$", { regex: true }), ["src/a.ts:2: l2", "src/a.ts:3: l3"]);
  const ex = await sb.exec("ls");
  assert.equal(ex.exitCode, 127);
  assert.equal(ex.stderr, NO_SHELL_MESSAGE);

  await sb.writeFile("README.md", "hello\nworld");
  await sb.writeFile("new.txt", "n");
  await sb.deleteFile("docs/x.md");
  assert.deepEqual(await sb.gitStatus(), [{ path: "README.md", status: "M" }, { path: "docs/x.md", status: "D" }, { path: "new.txt", status: "A" }]);
  const diff = await sb.gitDiff({ path: "README.md" });
  assert.match(diff, /^diff --git a\/README\.md b\/README\.md/);
  assert.match(diff, /\n\+world/);
  assert.equal(await sb.revertFile("README.md"), true);
  assert.equal((await sb.readFile("README.md"))!.content, "hello");
  assert.equal(await sb.readFile("docs/x.md"), null, "deleted base file is gone from the tree");
  assert.equal((await sb.listFiles()).includes("docs/x.md"), false);
  assert.match(await sb.gitDiff({ path: "docs/x.md" }), /deleted file mode/);
  // deletions persist through the store (tombstone) and survive a reload
  const store = memoryFileStore([{ path: "keep.txt", content: "k" }, { path: "gone.txt", content: "g" }]);
  await new VirtualSandbox(store).deleteFile("gone.txt");
  const reloaded = new VirtualSandbox(store);
  assert.deepEqual(await reloaded.gitStatus(), [{ path: "gone.txt", status: "D" }]);
  assert.deepEqual(await reloaded.listFiles(), ["keep.txt"]);
  assert.equal(await reloaded.revertFile("gone.txt"), true);
  assert.equal((await reloaded.readFile("gone.txt"))!.content, "g");
  await reloaded.writeFile("tmp.txt", "t");
  await reloaded.deleteFile("tmp.txt");
  assert.equal(store.files.has("tmp.txt"), false, "files created in-session are removed outright");

  const wt = await sb.createWorktree("w1");
  await sb.writeFile("src/a.ts", "changed", { worktree: wt.worktree });
  assert.equal((await sb.readFile("src/a.ts"))!.content, "l1\nl2\nl3\nl4", "main tree isolated from the worktree");
  assert.equal((await sb.readFile("src/a.ts", { worktree: wt.worktree }))!.content, "changed");
  assert.deepEqual(await sb.mergeWorktree(wt.worktree), { ok: true, conflicts: [], changedFiles: ["src/a.ts"] });
  assert.equal((await sb.readFile("src/a.ts"))!.content, "changed");

  const w2 = await sb.createWorktree("w2");
  await sb.writeFile("new.txt", "from worktree", { worktree: w2.worktree });
  await sb.writeFile("new.txt", "from main");
  const merge = await sb.mergeWorktree(w2.worktree);
  assert.equal(merge.ok, false);
  assert.deepEqual(merge.conflicts, ["new.txt"]);
  assert.equal(unifiedDiff("x", "a\nb", "a\nc"), "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n-b\n+c");
  assert.ok(globToRegExp("**/*.{ts,tsx}").test("src/x/y.tsx"));
});

test("ShellSandbox contract on a real shell + git: ranged reads, chunked writes, search, base-ref diffs, revert, worktree merge", async () => {
  const hasGit = spawnSync("git", ["--version"]).status === 0;
  if (!hasGit) return;
  const dir = mkdtempSync(join(tmpdir(), "albireo-ws-"));
  try {
    const sb = new LocalShellSandbox(dir);
    sb.setSeed({ files: [{ path: "src/app.ts", content: "export const v = 1;\nexport const w = 2;\n" }, { path: "README.md", content: "# Demo\n" }] });
    const r = await sb.exec("git log --oneline | wc -l");
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout.trim(), "1");
    assert.deepEqual(await sb.readFile("src/app.ts", { startLine: 2, endLine: 2 }), { content: "export const w = 2;", totalLines: 3 });
    const big = "x".repeat(150_000) + "\nend";
    await sb.writeFile("big.txt", big);
    assert.equal((await sb.readFile("big.txt"))!.content, big, "chunked base64 write round-trips");
    await sb.writeFile("src/app.ts", "export const v = 10;\nexport const w = 2;\n");
    const hits = await sb.search("const w");
    assert.ok(hits.some((h) => h.startsWith("src/app.ts:2:")), hits.join("|"));
    const status = await sb.gitStatus();
    assert.deepEqual(status.map((s) => `${s.status} ${s.path}`).sort(), ["A big.txt", "M src/app.ts"]);
    assert.match(await sb.gitDiff({ path: "src/app.ts" }), /\+export const v = 10;/);
    const changed = await sb.changedFiles();
    assert.equal(changed.find((c) => c.path === "src/app.ts")!.originalContent, "export const v = 1;\nexport const w = 2;\n");
    assert.equal(await sb.revertFile("big.txt"), true);
    assert.deepEqual((await sb.gitStatus()).map((s) => s.path), ["src/app.ts"]);

    const wt = await sb.createWorktree("builder-1");
    await sb.writeFile("README.md", "# Demo\nfrom builder\n", { worktree: wt.worktree });
    assert.equal((await sb.readFile("README.md"))!.content, "# Demo", "worktree edits are isolated");
    const merged = await sb.mergeWorktree(wt.worktree);
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.equal((await sb.readFile("README.md"))!.content, "# Demo\nfrom builder");
    // diffs stay relative to the session base even after checkpoint/merge commits
    assert.deepEqual((await sb.gitStatus()).map((s) => s.path).sort(), ["README.md", "src/app.ts"]);
    assert.equal((await sb.listFiles()).some((p) => p.includes(".albireo-worktrees")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("E2B adapter: creates a sandbox, runs commands over envd Connect, maps preview ports, pauses and resumes", async () => {
  const calls: Array<{ url: string; body?: unknown; headers: Record<string, string> }> = [];
  const fakeFetch = async (url: string, init?: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init?.headers || {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ url, body: init?.body, headers });
    if (url === "https://api.e2b.app/sandboxes") return Response.json({ sandboxID: "sbx1", envdAccessToken: "tok", domain: "e2b.app" });
    if (url.endsWith("/process.Process/Start")) {
      const frames = [
        connectEnvelope({ event: { start: { pid: 1 } } }),
        connectEnvelope({ event: { data: { stdout: btoa("hi\n") } } }),
        connectEnvelope({ event: { data: { stderr: btoa("warn\n") } } }),
        connectEnvelope({ event: { end: { exitCode: 3, exited: true } } }),
        connectEnvelope({}, 2),
      ];
      const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
      let o = 0;
      for (const f of frames) { all.set(f, o); o += f.length; }
      return new Response(all, { headers: { "content-type": "application/connect+json" } });
    }
    if (url.includes("/pause") || url.includes("/connect")) return Response.json({ sandboxID: "sbx1" });
    return new Response("nope", { status: 404 });
  };
  let savedId = "";
  const sb = new E2BSandbox("e2b_key", { fetch: fakeFetch, onSandboxId: (id) => { savedId = id; } });
  const r = await sb.exec("echo hi");
  assert.equal(savedId, "sbx1");
  assert.equal(calls[0].headers["x-api-key"], "e2b_key");
  assert.equal(r.exitCode, 3);
  assert.equal(r.stdout, "hi\n");
  assert.equal(r.stderr, "warn\n");
  const execCall = calls.filter((c) => c.url.endsWith("/process.Process/Start")).pop()!;
  assert.equal(execCall.url, "https://49983-sbx1.e2b.app/process.Process/Start");
  assert.equal(execCall.headers["x-access-token"], "tok");
  const sent = parseConnectFrames(execCall.body as Uint8Array)[0].msg as { process: { cmd: string; args: string[] } };
  assert.equal(sent.process.cmd, "/bin/bash");
  assert.match(sent.process.args[1], /echo hi/);
  assert.equal(await sb.previewUrl(5173), "https://5173-sbx1.e2b.app");
  await sb.pause();
  assert.ok(calls.some((c) => c.url === "https://api.e2b.app/sandboxes/sbx1/pause"));
  const resumed = new E2BSandbox("k", { sandboxId: "sbx1", fetch: fakeFetch });
  await resumed.ensure();
  assert.ok(calls.some((c) => c.url === "https://api.e2b.app/sandboxes/sbx1/connect"));
  assert.equal(sb.info().capabilities.shell, true);
});

test("Daytona adapter: creates a sandbox, executes through the toolbox API, resolves preview URLs", async () => {
  const seen: string[] = [];
  const fakeFetch = async (url: string, init?: RequestInit) => {
    seen.push(`${init?.method || "GET"} ${url.replace("https://app.daytona.io/api", "")}`);
    if (url.endsWith("/sandbox") && init?.method === "POST") return Response.json({ id: "dt1", state: "starting" });
    if (url.endsWith("/sandbox/dt1")) return Response.json({ id: "dt1", state: "started" });
    if (url.endsWith("/toolbox/dt1/toolbox/process/execute")) {
      const body = JSON.parse(String(init?.body));
      assert.match(body.command, /^bash -lc '/);
      return Response.json({ exitCode: 0, result: "ok\n" });
    }
    if (url.endsWith("/ports/8080/preview-url")) return Response.json({ url: "https://8080-dt1.proxy.daytona.works" });
    return new Response("{}", { status: 404 });
  };
  const sb = new DaytonaSandbox("dtn_key", { fetch: fakeFetch, pollMs: 1 });
  const r = await sb.exec("echo ok");
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout, "ok\n");
  assert.equal(await sb.previewUrl(8080), "https://8080-dt1.proxy.daytona.works");
  assert.equal(seen[0], "POST /sandbox");
});

test("Orbit / vm_url adapter speaks orbitd shell.exec RPC and parses ranged reads", async () => {
  const frames: Array<Record<string, unknown>> = [];
  const t = httpOrbitTransport("https://vm.example.com/", async (_u, init) => {
    const f = JSON.parse(String(init?.body));
    frames.push(f);
    const cmd = String(f.params.cmd);
    if (cmd.includes("sed -n")) return Response.json({ ok: true, result: { stdout: "4\n@@ALB@@\nline2\nline3\n", stderr: "", code: 0 } });
    return Response.json({ ok: true, result: { stdout: "ALB_READY\n", stderr: "", code: 0 } });
  });
  const sb = new OrbitSandbox(t, { taskId: "11111111-2222-3333-4444-555555555555", previewBase: "https://vm.example.com" });
  const r = await sb.readFile("a.txt", { startLine: 2, endLine: 3 });
  assert.deepEqual(r, { content: "line2\nline3", totalLines: 5 });
  assert.equal(frames[0].type, "rpc");
  assert.equal(frames[0].method, "shell.exec");
  assert.match(String((frames[frames.length - 1].params as Record<string, unknown>).cmd), /albireo-workspace\/11111111-2222-3333-4444-555555555555/);
  assert.equal(await sb.previewUrl(3000), "https://vm.example.com/__port/3000/");
});

test("runtime selection prefers Orbit > Daytona > E2B > instant sandbox, and falls back when a VM cannot start", async () => {
  assert.equal(resolveRuntimeKind("auto", {}), "virtual");
  assert.equal(resolveRuntimeKind("auto", { e2b: "k" }), "e2b");
  assert.equal(resolveRuntimeKind("auto", { e2b: "k", daytona: "d" }), "daytona");
  assert.equal(resolveRuntimeKind("auto", { e2b: "k", vmUrl: "https://vm" }), "orbit");
  assert.equal(resolveRuntimeKind("auto", { vmUrl: "ssh://dev@vm" }), "virtual", "ssh endpoints need the Orbit tunnel");
  assert.equal(resolveRuntimeKind("daytona", { e2b: "k" }), "virtual", "explicit choice without a key falls back");
  const store = memoryFileStore([{ path: "a", content: "1" }]);
  const broken = new E2BSandbox("bad", { fetch: async () => new Response("unauthorized", { status: 401 }) });
  const rt = await ensureRuntimeWithFallback(broken, store);
  assert.equal(rt.kind, "virtual");
  assert.equal(rt.info().fallbackFrom, "e2b");
  assert.match(rt.info().note || "", /401/);
});

test("host-side GitHub PR proxy commits via the git data API and never needs the VM", async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> | null; auth: string }> = [];
  const f = async (url: string, init?: RequestInit) => {
    const path = url.replace("https://api.github.com/repos/acme/app", "");
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init?.method || "GET", path, body, auth: String((init?.headers as Record<string, string>).authorization) });
    if (path === "") return Response.json({ default_branch: "main" });
    if (path === "/git/ref/heads/main") return Response.json({ object: { sha: "base" } });
    if (path === "/git/commits/base") return Response.json({ tree: { sha: "tree0" } });
    if (path === "/git/blobs") return Response.json({ sha: `blob-${body!.content}` });
    if (path === "/git/trees") return Response.json({ sha: "tree1" });
    if (path === "/git/commits") return Response.json({ sha: "c1" });
    if (path === "/git/refs") return Response.json({ ref: body!.ref }, { status: 201 });
    if (path === "/pulls") return Response.json({ html_url: "https://github.com/acme/app/pull/7", number: 7 }, { status: 201 });
    return new Response("{}", { status: 404 });
  };
  const pr = await createPullRequestHostSide({ token: "ghp_secret", repo: "https://github.com/acme/app.git", title: "Add retry", branch: "feat/retry", files: [{ path: "a.ts", content: "A", originalContent: "" }, { path: "old.ts", content: null, originalContent: "x" }], seed: "t", fetch: f });
  assert.deepEqual(pr, { url: "https://github.com/acme/app/pull/7", number: 7, branch: "feat/retry" });
  const tree = calls.find((c) => c.path === "/git/trees")!.body!;
  assert.deepEqual(tree.tree, [{ path: "a.ts", mode: "100644", type: "blob", sha: "blob-A" }, { path: "old.ts", mode: "100644", type: "blob", sha: null }]);
  assert.ok(calls.every((c) => c.auth === "Bearer ghp_secret"));
  assert.deepEqual(calls.find((c) => c.path === "/pulls")!.body, { title: "Add retry", head: "feat/retry", base: "main", body: "Opened from Albireo Workspace.", draft: false });
});

/* ====================================================================================
 * 7. Durable session core
 * ==================================================================================== */

async function readNdjson(res: Response): Promise<Array<Record<string, unknown>>> {
  const text = await res.text();
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("WorkspaceSessionCore: durable run with replay/reattach, single-run lock, and live control", async () => {
  let release!: () => void;
  const applied: unknown[] = [];
  const core = new WorkspaceSessionCore({} as never, memoryEventLog(), { waitUntil: () => {} }, async (_env, p) => {
    await p.emit({ type: "run", runId: "r1" });
    p.onSession?.({ apply: async (c: unknown) => { applied.push(c); return true; } } as never, "r1");
    await p.emit({ type: "delta", kind: "reasoning", text: "thinking…" });
    await p.emit({ type: "delta", kind: "text", text: "Hel" });
    await new Promise<void>((r) => { release = r; });
    await p.emit({ type: "delta", kind: "text", text: "lo" });
    return { error: null, result: null, payload: { status: "completed", files: [{ path: "a.ts", content: "x".repeat(100) }], messages: [{ kind: "assistant", content: "Hello" }] } };
  });
  const start = await core.fetch(new Request("https://s/start", { method: "POST", body: JSON.stringify({ taskId: "t", userId: "u", prompt: "hi" }) }));
  await new Promise((r) => setTimeout(r, 5));
  const busy = await core.fetch(new Request("https://s/start", { method: "POST", body: "{}" }));
  assert.equal(busy.status, 409);
  const status = (await (await core.fetch(new Request("https://s/status"))).json()) as { live: boolean; runId: string };
  assert.deepEqual([status.live, status.runId], [true, "r1"]);
  const ctl = (await (await core.fetch(new Request("https://s/control", { method: "POST", body: JSON.stringify({ action: "steer", text: "use lib/http.ts" }) }))).json()) as { ok: boolean; live: boolean };
  assert.deepEqual(ctl, { ok: true, live: true });
  assert.equal((applied[0] as { action: string }).action, "steer");
  const reattach = core.fetch(new Request("https://s/events?after=1"));
  release();
  const live = await readNdjson(await start);
  // Streaming deltas coalesce (~50ms) and reasoning goes to live subscribers only (never the log):
  // the exact delta count may vary with timer luck, the joined text and done tail must not.
  const liveTypes = live.filter((e) => e.type !== "attached").map((e) => e.type);
  assert.equal(liveTypes[0], "run");
  assert.equal(liveTypes[liveTypes.length - 1], "done");
  assert.equal(live.filter((e) => e.type === "delta" && e.kind !== "reasoning").map((e) => e.text).join(""), "Hello");
  assert.ok(live.some((e) => e.kind === "reasoning"), "reasoning delta reached live subscribers");
  const doneEv = live.find((e) => e.type === "done")!;
  assert.deepEqual(doneEv.changedPaths, ["a.ts"], "slim done replaces file contents with changed paths");
  assert.equal(doneEv.files, undefined);
  assert.equal(doneEv.messages, undefined);
  assert.equal(doneEv.messageCount, 1);
  assert.equal(doneEv.taskId, "t", "events are tagged with their task id");
  const re = await readNdjson(await reattach);
  assert.ok(re.some((e) => e.type === "done"));
  assert.equal(re.filter((e) => e.type === "delta" && e.kind !== "reasoning").map((e) => e.text).join(""), "Hello", "reattached tab receives the coalesced stream");
  assert.ok(re.filter((e) => typeof e.seq === "number").every((e, i, xs) => i === 0 || (e.seq as number) > (xs[i - 1].seq as number)), "replayed seqs are strictly increasing");
  const after = await readNdjson(await core.fetch(new Request("https://s/events?after=0")));
  assert.ok(!after.some((e) => e.kind === "reasoning"), "reasoning deltas are not persisted to the replay log");
  assert.equal(after[after.length - 1].type, "attached");
  assert.equal(after[after.length - 1].live, false);
  const idle = (await (await core.fetch(new Request("https://s/control", { method: "POST", body: JSON.stringify({ action: "pause" }) }))).json()) as { live: boolean };
  assert.equal(idle.live, false);
});

/* ====================================================================================
 * 8. HTTP routes (direct mode, real migrations on node:sqlite)
 * ==================================================================================== */

function makeD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").filter((n) => n.endsWith(".sql")).sort()) sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  const prepare = (sql: string, args: unknown[]) => ({
    async first<T>() { return (sqlite.prepare(sql).get(...(args as never[])) ?? null) as T | null; },
    async all<T>() { return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] }; },
    async run() { return sqlite.prepare(sql).run(...(args as never[])); },
  });
  return { prepare(sql: string) { return { ...prepare(sql, []), bind: (...args: unknown[]) => prepare(sql, args) }; } } as unknown as D1Database;
}

async function wsEnv() {
  const db = makeD1();
  const t = new Date().toISOString();
  await db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'U', 'u1@example.com', 1, ?, ?)`).bind(t, t).run();
  await db.prepare(`INSERT INTO user_plan (userId, plan, comped, grantedAt, updatedAt) VALUES ('u1', 'pro', 0, ?, ?)`).bind(t, t).run();
  return { DB: db, ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32))), BETTER_AUTH_URL: "https://albireo.test", OPENROUTER_API_KEY: "sk-or-platform" };
}

function makeCtx() {
  const waits: Promise<unknown>[] = [];
  return { ctx: { waitUntil(p: Promise<unknown>) { waits.push(p); } } as unknown as ExecutionContext, flush: () => Promise.all(waits.splice(0)) };
}

async function call(env: Awaited<ReturnType<typeof wsEnv>>, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const { ctx, flush } = makeCtx();
  const url = new URL(`https://albireo.test${path}`);
  const res = await handleWorkspace(new Request(url, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined }), env as never, ctx, url, "u1");
  // Drain the body first: streamed runs write through a TransformStream inside waitUntil,
  // so the background work only finishes while someone is reading.
  const text = await res.text();
  await flush();
  return new Response(text, { status: res.status, headers: res.headers });
}

test("routes: create a v2 session, run Fusion end-to-end over streaming OpenRouter, then exec / changes / revert / control / PR guards", async () => {
  const env = await wsEnv();
  const created = await call(env, "POST", "/api/workspace/tasks", { template: "web", subagentPolicy: "parallel", spendCapUsd: 2.5, maxConcurrency: 4 });
  assert.equal(created.status, 201);
  const cj = (await created.json()) as { task: Record<string, unknown>; runtime: { kind: string } };
  assert.equal(cj.task.subagentPolicy, "parallel");
  assert.equal(cj.task.spendCapUsd, 2.5);
  assert.equal(cj.task.maxConcurrency, 4);
  assert.equal(cj.task.runtime, "auto");
  assert.equal(cj.runtime.kind, "virtual", "no VM keys → instant sandbox");
  const id = String(cj.task.id);

  const bodies: Array<Record<string, unknown>> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body));
    bodies.push(b);
    const n = bodies.length;
    const usage = '"usage":{"prompt_tokens":2000,"completion_tokens":50,"prompt_tokens_details":{"cached_tokens":1500}}';
    if (n === 1) {
      const args = JSON.stringify({ path: "index.html", old_str: "<title>Albireo Sandbox</title>", new_str: "<title>Pomodoro</title>" });
      return sseResponse([`data: {"choices":[{"delta":{"content":"Renaming the title."}}]}\n`, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"edit_file","arguments":${JSON.stringify(args)}}}]},"finish_reason":"tool_calls"}],${usage}}\n`]);
    }
    return sseResponse([`data: {"choices":[{"delta":{"content":"Title updated."},"finish_reason":"stop"}],${usage}}\n`]);
  }) as typeof fetch;
  try {
    const run = await call(env, "POST", `/api/workspace/tasks/${id}/run`, { prompt: "Rename the page title to Pomodoro", pair: "albireo/vega", effort: "medium" });
    const rj = (await run.json()) as { ok: boolean; messages: Array<{ kind: string; content: string; role: string }>; stats: Record<string, number>; task: { status: string } };
    assert.equal(run.status, 200, JSON.stringify(rj).slice(0, 400));
    assert.equal(rj.ok, true);
    assert.equal(rj.task.status, "idle");
    assert.equal(rj.messages[rj.messages.length - 1].content, "Title updated.");
    assert.equal(rj.stats.turns, 2);
    assert.equal(rj.stats.sidekickTurns, 2);
    assert.equal(rj.stats.cacheHitPct, 75);
    assert.ok(Number(rj.stats.savedUsd) > 0, "Lead-only savings reported");
    assert.equal(bodies[0].model, "qwen/qwen4-35b-a3b");
    assert.deepEqual(bodies[0].reasoning, { effort: "medium" });
    assert.equal(bodies[0].stream, true);
    const sys = (bodies[0].messages as ChatMessage[])[0].content as string;
    assert.doesNotMatch(sys, /index\.html/, "file list lives in the workspace_context message, not the system prompt");
    assert.equal(JSON.stringify((bodies[0].messages as ChatMessage[])[0]), JSON.stringify((bodies[1].messages as ChatMessage[])[0]));
    const usageRows = await env.DB.prepare(`SELECT role, model, baselineUsd, savedUsd, reason FROM usage_log WHERE userId = 'u1'`).all();
    assert.equal(usageRows.results.length, 2);
    assert.match(String((usageRows.results[0] as Record<string, unknown>).reason), /^workspace:/);

    const changes = (await (await call(env, "GET", `/api/workspace/tasks/${id}/changes`)).json()) as { files: Array<{ path: string; added: number; status: string }> };
    assert.deepEqual(changes.files.map((f) => [f.path, f.status]), [["index.html", "modified"]]);

    const exec = await call(env, "POST", `/api/workspace/tasks/${id}/exec`, { command: "ls" });
    assert.equal(exec.status, 409, "no shell on the instant sandbox");

    const rev = await call(env, "POST", `/api/workspace/tasks/${id}/revert`, { path: "index.html" });
    assert.equal(((await rev.json()) as { ok: boolean }).ok, true);
    const after = (await (await call(env, "GET", `/api/workspace/tasks/${id}/changes`)).json()) as { files: unknown[] };
    assert.equal(after.files.length, 0);

    const file = (await (await call(env, "GET", `/api/workspace/tasks/${id}/file?path=index.html&start=1&end=2`)).json()) as { content: string; totalLines: number };
    assert.equal(file.content.split("\n").length, 2);

    const bad = await call(env, "POST", `/api/workspace/tasks/${id}/control`, { action: "explode" });
    assert.equal(bad.status, 400);
    const noText = await call(env, "POST", `/api/workspace/tasks/${id}/control`, { action: "steer" });
    assert.equal(noText.status, 400);
    const cap = (await (await call(env, "POST", `/api/workspace/tasks/${id}/control`, { action: "set_spend_cap", usd: 7 })).json()) as { ok: boolean; live: boolean; task: { spendCapUsd: number } };
    assert.deepEqual([cap.ok, cap.live, cap.task.spendCapUsd], [true, false, 7]);
    const conc = (await (await call(env, "POST", `/api/workspace/tasks/${id}/control`, { action: "set_concurrency", maxConcurrency: 2 })).json()) as { task: { maxConcurrency: number } };
    assert.equal(conc.task.maxConcurrency, 2);

    const pr = await call(env, "POST", `/api/workspace/tasks/${id}/pr`, { title: "x" });
    assert.equal(pr.status, 409);

    const got = (await (await call(env, "GET", `/api/workspace/tasks/${id}`)).json()) as { subagents: unknown[]; live: boolean; task: { status: string } };
    assert.deepEqual(got.subagents, []);
    assert.equal(got.live, false);

    const patched = (await (await call(env, "PATCH", `/api/workspace/tasks/${id}`, { subagentPolicy: "single", runtime: "e2b", signOff: false })).json()) as { task: Record<string, unknown>; runtime: { kind: string } };
    assert.deepEqual([patched.task.subagentPolicy, patched.task.runtime, patched.task.signOff, patched.runtime.kind], ["single", "e2b", false, "virtual"]);

    const boot = (await (await call(env, "GET", "/api/workspace/bootstrap")).json()) as { runtimes: Record<string, boolean>; durable: boolean };
    assert.deepEqual([boot.runtimes.e2b, boot.durable], [false, false]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("routes: a run streams NDJSON events including live deltas and a final done payload", async () => {
  const env = await wsEnv();
  const id = String((((await (await call(env, "POST", "/api/workspace/tasks", { template: "blank" })).json()) as { task: { id: string } }).task.id));
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => sseResponse(['data: {"choices":[{"delta":{"content":"Hello "}}]}\n', 'data: {"choices":[{"delta":{"content":"there"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n'])) as typeof fetch;
  try {
    const res = await call(env, "POST", `/api/workspace/tasks/${id}/run`, { prompt: "say hello", pair: "albireo/vega" }, { accept: "application/x-ndjson" });
    assert.match(res.headers.get("content-type") || "", /ndjson/);
    const events = await readNdjson(res);
    const types = events.map((e) => e.type);
    assert.ok(types.includes("run") && types.includes("runtime") && types.includes("step"));
    assert.deepEqual(events.filter((e) => e.type === "delta").map((e) => e.text), ["Hello ", "there"]);
    const done = events.find((e) => e.type === "done")!;
    assert.equal(done.ok, true);
    assert.equal(renderReceipt({ status: "completed", summary: "s", diff_stat: { files: 1, added: 2, removed: 0 }, changed_files: ["a"], test_summary: "✓", failing_tail: "", attempts: 1 }).split("\n")[0], '<handoff_receipt status="completed">');
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ====================================================================================
 * 9. Chat Mode: zero-VM chat with Auto Web Search
 * ==================================================================================== */

function fakeSearch(results: SearchResult[] = [
  { title: "Release notes", url: "https://example.com/notes", snippet: "v2 shipped today", domain: "example.com" },
  { title: "Announcement", url: "https://news.example.org/a", snippet: "Big news", domain: "news.example.org" },
]) {
  const queries: string[] = [];
  const fetched: string[] = [];
  const client: SearchClient = {
    backend: "duckduckgo",
    async search(q) { queries.push(q); return { results, backend: "duckduckgo" }; },
    async fetchPage(u) { fetched.push(u); assertPublicUrl(u); return { url: u, title: "Page", domain: new URL(u).hostname, text: "body", truncated: false }; },
  };
  return { client, queries, fetched };
}

function chatDeps(llm: ChatDeps["llm"], search: SearchClient | null) {
  const records: StoredMessage[] = [];
  const events: Array<Record<string, unknown>> = [];
  const deps: ChatDeps = {
    llm, search, control: new RunControl(), spend: new SpendGuard(null), pauseWaitMs: 2_000,
    emit: (ev) => { events.push(ev); },
    record: async (m) => {
      const row: StoredMessage = { id: String(records.length), kind: m.kind, role: m.role, model: m.model, reason: m.reason, content: m.content, metaJson: m.meta ? JSON.stringify(m.meta) : null, createdAt: new Date().toISOString() };
      records.push(row);
      return row;
    },
  };
  return { deps, records, events };
}

const chatOpts = (over: Partial<ChatOptions> = {}): ChatOptions => ({ prompt: "What is a closure in JavaScript?", history: [], pair: VEGA, effort: "medium", dial: "balanced", webSearch: "auto", today: "2026-12-10", ...over });

test("chat auto search: a plain question is answered directly with zero search calls (tools offered, prefix-stable prompt)", async () => {
  const { client, queries } = fakeSearch();
  const llm = scriptedLlm([() => ({ text: "A closure is a function that captures variables from its scope." })]);
  const { deps, records } = chatDeps(llm.fn, client);
  const r = await runChat(chatOpts(), deps);
  assert.equal(r.status, "completed");
  assert.equal(queries.length, 0, "no search for general knowledge");
  assert.equal(llm.calls.length, 1);
  const body = llm.calls[0].body;
  assert.deepEqual((body.tools as ToolDef[]).map((t) => t.function.name), ["web_search", "web_fetch"]);
  assert.deepEqual(body.reasoning, { effort: llm.calls[0].effort });
  const sys = JSON.stringify((body.messages as ChatMessage[])[0]);
  assert.match(sys, /2026-12-10/);
  assert.match(sys, /only when needed/);
  assert.doesNotMatch(sys, /workspace_context|run_command|delegate_to_sidekick/, "no coding harness in chat");
  assert.equal(chatSystemPrompt("auto", "2026-12-10"), chatSystemPrompt("auto", "2026-12-10"));
  const last = records[records.length - 1];
  assert.equal(last.kind, "assistant");
  assert.equal(JSON.parse(last.metaJson!).sources, undefined);
  assert.equal(JSON.parse(last.metaJson!).turnCounted, true);
});

test("chat auto search: the model calls web_search, gets structured sources, and the reply carries source metadata", async () => {
  const { client, queries } = fakeSearch();
  const llm = scriptedLlm([
    () => ({ toolCalls: [tc("web_search", { query: "albireo v2 release" }), tc("web_search", { query: "albireo news" })] }),
    (plan) => {
      const tools = (plan.body.messages as ChatMessage[]).filter((m) => m.role === "tool");
      assert.equal(tools.length, 2, "both parallel searches answered");
      assert.match(String(tools[0].content), /\[1\] Release notes\nhttps:\/\/example\.com\/notes/);
      return { text: "It shipped today [Release notes](https://example.com/notes)." };
    },
  ]);
  const { deps, records, events } = chatDeps(llm.fn, client);
  const r = await runChat(chatOpts({ prompt: "What did Albireo release today?" }), deps);
  assert.equal(r.status, "completed");
  assert.deepEqual(queries.sort(), ["albireo news", "albireo v2 release"]);
  const toolRows = records.filter((m) => m.kind === "tool");
  assert.equal(toolRows.length, 2);
  const tm = JSON.parse(toolRows[0].metaJson!);
  assert.equal(tm.tool, "web_search");
  assert.deepEqual(Object.keys(tm.sources[0]).sort(), ["domain", "snippet", "title", "url"]);
  assert.equal(tm.turnCounted, true, "the first tool row carries the model turn's usage");
  const final = records[records.length - 1];
  const fm = JSON.parse(final.metaJson!);
  assert.equal(final.kind, "assistant");
  assert.deepEqual(fm.sources.map((s: { domain: string }) => s.domain), ["example.com", "news.example.org"]);
  assert.equal(fm.searches, 2);
  assert.ok(events.some((e) => e.type === "search" && e.phase === "end"));
  assert.equal(llm.calls[1].model, llm.calls[0].model, "tool continuation stays on the same model (warm cache)");
});

test("chat: tool loops are bounded and the last step is forced to answer", async () => {
  const { client, queries } = fakeSearch();
  const script: Responder[] = [];
  for (let i = 0; i < 3; i++) script.push(() => ({ toolCalls: [tc("web_search", { query: `q${i}` })] }));
  script.push((plan) => { assert.equal(plan.body.tool_choice, "none"); return { text: "Done." }; });
  const llm = scriptedLlm(script);
  const { deps } = chatDeps(llm.fn, client);
  const r = await runChat(chatOpts({ maxToolSteps: 3 }), deps);
  assert.equal(r.finalText, "Done.");
  assert.equal(queries.length, 3);
});

test("chat webSearch off omits search tools; always searches the prompt before the first model call", async () => {
  const off = scriptedLlm([() => ({ text: "Offline answer." })]);
  const s1 = fakeSearch();
  const a = chatDeps(off.fn, s1.client);
  await runChat(chatOpts({ webSearch: "off" }), a.deps);
  assert.equal(off.calls[0].body.tools, undefined);
  assert.equal(off.calls[0].body.tool_choice, undefined);
  assert.match(JSON.stringify((off.calls[0].body.messages as ChatMessage[])[0]), /Web access is off/);
  assert.equal(s1.queries.length, 0);

  const s2 = fakeSearch();
  const always = scriptedLlm([(plan) => {
    const msgs = plan.body.messages as ChatMessage[];
    assert.ok(msgs.some((m) => m.role === "tool" && String(m.content).includes("Release notes")), "results attached before the first call");
    return { text: "Grounded." };
  }]);
  const b = chatDeps(always.fn, s2.client);
  await runChat(chatOpts({ webSearch: "always", prompt: "latest albireo pricing" }), b.deps);
  assert.deepEqual(s2.queries, ["latest albireo pricing"]);
  assert.equal(JSON.parse(b.records[b.records.length - 1].metaJson!).sources.length, 2);
});

test("chat session: steer is applied mid-run and stop cancels cleanly", async () => {
  const { client } = fakeSearch();
  let session: ReturnType<typeof createChatSession>;
  const llm = scriptedLlm([
    () => { void session.apply({ action: "steer", subagentId: null, text: "Answer in French" }); return { toolCalls: [tc("web_search", { query: "x" })] }; },
    (plan) => {
      assert.ok((plan.body.messages as ChatMessage[]).some((m) => m.role === "user" && String(JSON.stringify(m.content)).includes("Answer in French")));
      void session.apply({ action: "cancel", subagentId: null });
      return { toolCalls: [tc("web_search", { query: "y" })] };
    },
  ]);
  const { deps, records } = chatDeps(llm.fn, client);
  const { control: _c, ...rest } = deps;
  session = createChatSession(chatOpts(), rest);
  const r = await session.run();
  assert.equal(r.status, "cancelled");
  assert.ok(records.some((m) => m.kind === "steer"));
});

test("web_fetch SSRF guard rejects localhost, loopback, metadata, private and non-http(s) URLs", async () => {
  for (const bad of ["http://localhost/", "http://127.0.0.1:8080/x", "http://169.254.169.254/latest/meta-data/", "file:///etc/passwd", "http://10.0.0.5/", "http://192.168.1.1/",
    "http://[::1]/", "http://2130706433/", "http://metadata.google.internal/", "gopher://example.com/", "http://user:pw@example.com/", "http://foo.localhost/"]) {
    assert.throws(() => assertPublicUrl(bad), UnsafeUrlError, bad);
  }
  assert.equal(assertPublicUrl("https://example.com/a?b=1").hostname, "example.com");

  const hits: string[] = [];
  const client = createSearchClient({
    fetch: async (u) => {
      hits.push(u);
      if (u === "https://redirect.example.com/") return new Response("", { status: 302, headers: { location: "http://127.0.0.1/admin" } });
      return new Response("<html><head><title>Hi &amp; bye</title></head><body><nav>menu</nav><script>x()</script><p>Hello <b>world</b></p></body></html>", { headers: { "content-type": "text/html" } });
    },
  });
  for (const bad of ["http://localhost/", "http://127.0.0.1/", "http://169.254.169.254/", "file:///etc/passwd"]) {
    await assert.rejects(client.fetchPage(bad), UnsafeUrlError);
  }
  assert.equal(hits.length, 0, "blocked URLs are never fetched");
  await assert.rejects(client.fetchPage("https://redirect.example.com/"), UnsafeUrlError, "redirect hops are re-checked");
  const page = await client.fetchPage("https://ok.example.com/");
  assert.equal(page.title, "Hi & bye");
  assert.equal(page.text, "Hello world");

  const { deps, records } = chatDeps(scriptedLlm([() => ({ toolCalls: [tc("web_fetch", { url: "http://169.254.169.254/" })] }), () => ({ text: "Could not read it." })]).fn, client);
  await runChat(chatOpts(), deps);
  const t = records.find((m) => m.kind === "tool")!;
  assert.equal(JSON.parse(t.metaJson!).ok, false);
});

test("zero-key search: DuckDuckGo HTML parsing decodes redirect links and skips ads; Wikipedia fills in when DDG is empty", async () => {
  const ddg = `<div class="result results_links result--ad"><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a></div>
    <div class="result results_links results_links_deep web-result "><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdevelopers.cloudflare.com%2Fworkers%2F&amp;rut=abc">Cloudflare <b>Workers</b></a></h2>
    <a class="result__snippet" href="x">Build &amp; deploy serverless code.</a></div>`;
  const parsed = parseDuckDuckGoHtml(ddg);
  assert.deepEqual(parsed, [{ title: "Cloudflare Workers", url: "https://developers.cloudflare.com/workers/", snippet: "Build & deploy serverless code.", domain: "developers.cloudflare.com" }]);

  const seen: string[] = [];
  const client = createSearchClient({
    fetch: async (u) => {
      seen.push(new URL(u).hostname);
      if (u.includes("duckduckgo")) return new Response("<html>rate limited</html>", { status: 202, headers: { "content-type": "text/html" } });
      return new Response(JSON.stringify(["q", ["Vega"], ["A star"], ["https://en.wikipedia.org/wiki/Vega"]]), { headers: { "content-type": "application/json" } });
    },
  });
  const r = await client.search("vega star");
  assert.equal(r.backend, "wikipedia");
  assert.equal(r.results[0].url, "https://en.wikipedia.org/wiki/Vega");
  assert.deepEqual(seen, ["html.duckduckgo.com", "en.wikipedia.org"]);

  const exaSeen: Array<{ url: string; key: string | null }> = [];
  const exa = createSearchClient({
    exaKey: "exa-key",
    fetch: async (u, init) => {
      exaSeen.push({ url: u, key: new Headers(init?.headers).get("x-api-key") });
      return new Response(JSON.stringify({ results: [{ title: "Exa hit", url: "https://exa.example/x", highlights: ["fresh"] }] }), { headers: { "content-type": "application/json" } });
    },
  });
  const er = await exa.search("q");
  assert.equal(er.backend, "exa");
  assert.deepEqual(exaSeen, [{ url: "https://api.exa.ai/search", key: "exa-key" }]);
  assert.equal(er.results[0].snippet, "fresh");
  assert.equal(autoTitle("  how do   black holes form? I've always wondered about the physics behind it all, honestly"), "how do black holes form? I've always wondered about the…");
});

test("routes: a chat session creates zero files and no runtime, runs with auto web search, and blocks code-only routes", async () => {
  const env = await wsEnv();
  const created = await call(env, "POST", "/api/workspace/tasks", { mode: "chat", prompt: "What's new in Cloudflare Workers this week?", pair: "albireo/vega" });
  assert.equal(created.status, 201);
  const cj = (await created.json()) as { task: Record<string, unknown>; files: unknown[]; runtime: { kind: string } };
  assert.deepEqual([cj.task.mode, cj.task.webSearch, cj.task.runtime, cj.runtime.kind], ["chat", "auto", "none", "none"]);
  assert.equal(cj.task.title, "What's new in Cloudflare Workers this week?");
  assert.deepEqual(cj.files, []);
  const id = String(cj.task.id);
  const fileRows = await env.DB.prepare(`SELECT COUNT(*) AS n FROM workspace_file WHERE taskId = ?`).bind(id).first<{ n: number }>();
  assert.equal(Number(fileRows?.n), 0);
  for (const sub of ["tree", "changes", "preview"]) assert.equal((await call(env, "GET", `/api/workspace/tasks/${id}/${sub}`)).status, 409, sub);
  assert.equal((await call(env, "POST", `/api/workspace/tasks/${id}/exec`, { command: "ls" })).status, 409);

  const code = (await (await call(env, "POST", "/api/workspace/tasks", { template: "blank" })).json()) as { task: Record<string, unknown> };
  assert.deepEqual([code.task.mode, code.task.webSearch, code.task.pair], ["code", "auto", "albireo/mira"], "existing behaviour defaults to code + mira");

  const hosts: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u);
    hosts.push(new URL(url).hostname);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const usage = '"usage":{"prompt_tokens":800,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":400}}';
    // Built-in OpenRouter web search call routed through our Fusion Sidekick (`plugins: [{ id: "web" }]`).
    if (Array.isArray(body.plugins) && (body.plugins[0] as Record<string, unknown>)?.id === "web") {
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: "Cloudflare Workers shipped new features.",
            annotations: [{ type: "url_citation", url_citation: { url: "https://blog.cloudflare.com/workers/", title: "Workers update", content: "New things." } }],
          },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 120, completion_tokens: 30 },
      }), { headers: { "content-type": "application/json" } });
    }
    if (bodies.length === 1) {
      return sseResponse([`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"s1","function":{"name":"web_search","arguments":${JSON.stringify(JSON.stringify({ query: "cloudflare workers news" }))}}}]},"finish_reason":"tool_calls"}],${usage}}\n`]);
    }
    return sseResponse([`data: {"choices":[{"delta":{"content":"See [Workers update](https://blog.cloudflare.com/workers/)."},"finish_reason":"stop"}],${usage}}\n`]);
  }) as typeof fetch;
  try {
    const run = await call(env, "POST", `/api/workspace/tasks/${id}/run`, { prompt: "What's new in Cloudflare Workers this week?" }, { accept: "application/x-ndjson" });
    const events = await readNdjson(run);
    const done = events.find((e) => e.type === "done")! as Record<string, unknown> & { runtime: { kind: string }; stats: { turns: number } };
    assert.equal(done.ok, true, JSON.stringify(done).slice(0, 300));
    assert.equal(done.runtime.kind, "none");
    assert.equal(done.messages, undefined, "slim done carries no transcript (client refetches)");
    assert.equal(typeof done.messageCount, "number");
    assert.ok(events.some((e) => e.type === "runtime"));
    assert.ok(!hosts.some((h) => /e2b|daytona/.test(h)), "no VM provisioned");
    assert.equal(bodies.length, 3, "turn 1 + OpenRouter built-in web search + turn 2");
    assert.deepEqual(bodies[1].plugins, [{ id: "web", max_results: 5 }], "web_search uses OpenRouter built-in web plugin via Fusion");
    assert.deepEqual((bodies[0].tools as ToolDef[]).map((t) => t.function.name), ["web_search", "web_fetch"]);
    const full = (await (await call(env, "GET", `/api/workspace/tasks/${id}`)).json()) as { messages: Array<{ kind: string; content: string; metaJson: string }>; stats: { turns: number } };
    const last = full.messages[full.messages.length - 1];
    assert.equal(last.kind, "assistant");
    assert.equal(JSON.parse(last.metaJson).sources[0].domain, "blog.cloudflare.com");
    assert.equal(full.stats.turns, 2);
    const usageRows = await env.DB.prepare(`SELECT reason FROM usage_log WHERE userId = 'u1'`).all();
    assert.ok((usageRows.results as Array<{ reason: string }>).every((r) => r.reason.startsWith("workspace:chat:")));

    const patched = (await (await call(env, "PATCH", `/api/workspace/tasks/${id}`, { webSearch: "off", runtime: "e2b" })).json()) as { task: Record<string, unknown> };
    assert.deepEqual([patched.task.webSearch, patched.task.runtime], ["off", "none"]);
    const boot = (await (await call(env, "GET", "/api/workspace/bootstrap")).json()) as { tasks: Array<{ id: string; mode: string }>; pairs: Array<{ id: string }> };
    assert.equal(boot.tasks.find((t) => t.id === id)?.mode, "chat");
    assert.equal(boot.pairs[0].id, "albireo/mira", "Mira is the first featured default pair");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Mira default for free users + OpenRouter built-in web plugin directly on Fusion chat turns", async () => {
  const env = await wsEnv();
  // Downgrade u1 to free plan with no BYOK key: Mira must still be allowed on the platform key.
  await env.DB.prepare(`UPDATE user_plan SET plan = 'free' WHERE userId = 'u1'`).run();
  const created = await call(env, "POST", "/api/workspace/tasks", { mode: "chat", webSearch: "always", prompt: "Latest TypeScript release?" });
  assert.equal(created.status, 201);
  const cj = (await created.json()) as { task: Record<string, unknown> };
  assert.equal(cj.task.pair, "albireo/mira");
  const id = String(cj.task.id);

  const bodies: Array<Record<string, unknown>> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return sseResponse([
      `data: {"choices":[{"delta":{"content":"TypeScript 5.9 is out.","annotations":[{"type":"url_citation","url_citation":{"url":"https://devblogs.microsoft.com/typescript/","title":"TypeScript Blog"}}]},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":20}}\n`,
    ]);
  }) as typeof fetch;
  try {
    const run = await call(env, "POST", `/api/workspace/tasks/${id}/run`, { prompt: "Latest TypeScript release?" }, { accept: "application/x-ndjson" });
    const events = await readNdjson(run);
    const done = events.find((e) => e.type === "done")! as Record<string, unknown>;
    assert.equal(done.ok, true);
    assert.equal(done.messages, undefined, "slim done carries no transcript (client refetches)");
    assert.equal(bodies.length, 1, "single grounded Fusion turn with OpenRouter web plugin");
    assert.deepEqual(bodies[0].plugins, [{ id: "web", max_results: 5 }]);
    const full = (await (await call(env, "GET", `/api/workspace/tasks/${id}`)).json()) as { messages: Array<{ kind: string; metaJson: string }> };
    const last = full.messages[full.messages.length - 1];
    assert.equal(JSON.parse(last.metaJson).sources[0].domain, "devblogs.microsoft.com");
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ====================================================================================
 * 10. Wave-1 hardening: plans/allowance, write guards, import filter, resilience, TTFT, signals
 * ==================================================================================== */

test("plans: power is paid with a $600 allowance; unknown plans fall back to free, never uncapped", async () => {
  assert.ok(PAID_PLANS.has("power"));
  assert.deepEqual([PLAN_ALLOWANCE_USD.pro, PLAN_ALLOWANCE_USD.ultra, PLAN_ALLOWANCE_USD.power], [100, 275, 600]);
  assert.equal(planAllowanceUsd("power"), 600);
  assert.equal(planAllowanceUsd("mystery-plan"), 2, "unknown plans get the free allowance");
  assert.equal(planAllowanceUsd(null), 2);
  const env = await wsEnv();
  await env.DB.prepare(`UPDATE user_plan SET plan = 'power' WHERE userId = 'u1'`).run();
  const created = (await (await call(env, "POST", "/api/workspace/tasks", { template: "blank" })).json()) as { task: { id: string } };
  const task = (await loadTask(env as never, created.task.id, "u1"))!;
  const prep = await prepareRun(env as never, task, { pair: "albireo/vega" });
  assert.ok(prep.ok);
  assert.equal(prep.allowanceUsd, 600, "power plan USD allowance (no EUR conversion)");
  await env.DB.prepare(`UPDATE user_plan SET plan = 'mystery-plan' WHERE userId = 'u1'`).run();
  const prep2 = await prepareRun(env as never, task, { pair: "albireo/mira" });
  assert.ok(prep2.ok);
  assert.equal(prep2.allowanceUsd, 2, "unknown plan on the platform key is capped at the free allowance");
});

test("write_file without string content is rejected (no wipe); multi_edit validates atomically, then applies in order", async () => {
  const sb = vsb({ "a.txt": "original\n" });
  const llm = scriptedLlm([
    () => ({ toolCalls: [tc("write_file", { path: "a.txt" })] }),
    (p) => {
      assert.match(JSON.stringify(p.body.messages), /requires a string/, "the model sees why the write was rejected");
      return { toolCalls: [tc("multi_edit", { edits: [
        { path: "a.txt", old_str: "original", new_str: "changed" },
        { path: "a.txt", old_str: "changed", new_str: "final" },
      ] })] };
    },
    () => ({ text: "done" }),
  ]);
  const { deps, records } = mkDeps({ llm: llm.fn, sandbox: sb });
  const r = await runHarness(opts({ prompt: "edit a" }), deps);
  assert.equal(r.status, "completed");
  assert.equal((await sb.readFile("a.txt"))?.content, "final\n", "multi_edit applied both edits against evolving contents");
  const toolRecords = records.filter((m) => m.kind === "tool").map((m) => JSON.parse(m.metaJson || "{}"));
  assert.equal(toolRecords[0].ok, false, "content-less write_file failed");
  assert.equal(toolRecords[1].ok, true, "multi_edit succeeded");
  assert.ok(CORE_EDIT.includes("multi_edit") && TOOL_DEFS.multi_edit);

  // Atomicity: one bad edit writes nothing, not even the valid ones.
  const sb2 = vsb({ "a.txt": "one\n", "b.txt": "two\n" });
  const llm2 = scriptedLlm([
    () => ({ toolCalls: [tc("multi_edit", { edits: [
      { path: "a.txt", old_str: "one", new_str: "1" },
      { path: "b.txt", old_str: "missing", new_str: "x" },
    ] })] }),
    () => ({ text: "noted" }),
  ]);
  const d2 = mkDeps({ llm: llm2.fn, sandbox: sb2 });
  await runHarness(opts({ prompt: "edit both" }), d2.deps);
  assert.equal((await sb2.readFile("a.txt"))?.content, "one\n", "failed multi_edit wrote nothing");
  assert.equal((await sb2.readFile("b.txt"))?.content, "two\n");
});

test("GitHub import excludes only real lockfiles (by basename) and reports imported X of Y", async () => {
  assert.equal(isLockfilePath("src/block.ts"), false);
  assert.equal(isLockfilePath("src/unlock.css"), false);
  assert.equal(isLockfilePath("src/lockdown.ts"), false);
  assert.equal(isLockfilePath("package-lock.json"), true);
  assert.equal(isLockfilePath("sub/dir/Cargo.lock"), true);
  assert.equal(isLockfilePath("go.sum"), true);
  assert.equal(isLockfilePath("yarn.lock"), true);
  const realFetch = globalThis.fetch;
  const many = Array.from({ length: 85 }, (_, i) => ({ path: `src/f${i}.ts`, type: "blob", size: 10 }));
  const tree = [
    { path: "src/block.ts", type: "blob", size: 10 },
    { path: "src/unlock.css", type: "blob", size: 10 },
    { path: "package-lock.json", type: "blob", size: 10 },
    { path: "src/lockdown.ts", type: "blob", size: 10 },
    { path: "node_modules/pkg/index.ts", type: "blob", size: 10 },
    ...many,
  ];
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith("/repos/acme/app")) return Response.json({ default_branch: "main" });
    if (u.includes("/git/trees/")) return Response.json({ tree });
    if (u.includes("/contents/")) return new Response(`content of ${u.split("/contents/")[1].split("?")[0]}`);
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  try {
    const { files, total } = await importGitHubRepoDetailed("acme/app", null);
    assert.equal(total, 88, "eligible blobs before the 80-file cap (lockfile + node_modules excluded)");
    assert.equal(files.length, 80, "cap applies, and the shortfall is reportable as imported X of Y");
    assert.ok(files.some((f) => f.path === "src/block.ts"), "paths containing 'lock' as a substring are imported");
    assert.ok(files.some((f) => f.path === "src/lockdown.ts"));
    assert.ok(!files.some((f) => f.path === "package-lock.json"), "real lockfiles are excluded");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("callLlm retries pre-token 429/5xx failures; a failure after deltas streamed is not retried", async () => {
  const plan = buildLlmRequest({ role: "sidekick", model: "qwen/qwen4-35b-a3b", requestedEffort: "low", system: "S", tools: [], messages: [{ role: "user", content: "x" }] });
  let calls = 0;
  const res = await callLlm(async () => {
    calls++;
    if (calls < 3) return new Response('{"error":{"message":"overloaded"}}', { status: 503 });
    return sseResponse(['data: {"choices":[{"delta":{"content":"Hi"}}]}\n', 'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n']);
  }, "k", plan, () => {}, { retryBaseMs: 1 });
  assert.equal(res.ok, true);
  assert.equal(calls, 3, "two transient failures then success");

  let calls2 = 0;
  const res2 = await callLlm(async () => {
    calls2++;
    return sseResponse(['data: {"choices":[{"delta":{"content":"par"}}]}\n', 'data: {"error":{"message":"boom"}}\n']);
  }, "k", plan, () => {}, { retryBaseMs: 1 });
  assert.equal(res2.ok, false);
  assert.equal(calls2, 1, "no retry once tokens have streamed");
  assert.equal(res2.text, "par", "partial text is preserved");

  assert.equal(isRetryableLlmFailure({ ok: false, status: 429, failure: "upstream_429", error: "slow down" }), true);
  assert.equal(isRetryableLlmFailure({ ok: false, status: 402, failure: null, error: "no credits" }), false);
  assert.equal(isContextLengthFailure({ status: 400, error: "This model's maximum context length is 128000 tokens" }), true);
  assert.equal(isContextLengthFailure({ status: 400, error: "bad request" }), false);
  const msgs: ChatMessage[] = [
    { role: "user", content: "u0" }, { role: "assistant", content: "a0", tool_calls: [{ id: "c1" }] }, { role: "tool", tool_call_id: "c1", content: "t0" },
    { role: "user", content: "u1" }, { role: "assistant", content: "a1" }, { role: "user", content: "u2" },
  ];
  assert.deepEqual(truncateOldestTurns(msgs, 3).map((m) => m.role), ["user", "assistant", "user"], "cuts at a user boundary, keeping tool pairing intact");
});

test("harness compacts and retries once on context-length; partial streamed text persists on mid-stream failure", async () => {
  const hist: ChatMessage[] = Array.from({ length: 10 }, (_, i) =>
    i % 2 ? { role: "assistant", content: `old answer ${i} ${"x".repeat(300)}` } : { role: "user", content: `old question ${i} ${"x".repeat(300)}` });
  const plans: LlmCallPlan[] = [];
  let n = 0;
  const llm: HarnessDeps["llm"] = async (plan, onDelta) => {
    plans.push(plan);
    n++;
    if (n === 1) return llmOk({ ok: false, status: 400, failure: "upstream_400", error: "maximum context length exceeded" });
    await onDelta({ kind: "text", text: "recovered" });
    return llmOk({ text: "recovered" });
  };
  const { deps, records } = mkDeps({ llm, sandbox: vsb({ "README.md": "x" }) });
  const r = await runHarness(opts({ start: "lead", history: hist, compactBudgetChars: 4_000 }), deps);
  assert.equal(r.status, "completed");
  assert.equal(plans.length, 2, "one compact-and-retry");
  assert.ok(JSON.stringify(plans[1].body).length < JSON.stringify(plans[0].body).length, "retry sent a smaller context");
  assert.ok(records.some((m) => m.kind === "assistant" && m.content === "recovered"));

  const single = { id: "albireo/free", lead: "m/one", sidekick: "m/one" };
  const llm2: HarnessDeps["llm"] = async (_plan, onDelta) => {
    await onDelta({ kind: "text", text: "half an answer" });
    return llmOk({ ok: false, status: 503, failure: "upstream_503", error: "boom" });
  };
  const d2 = mkDeps({ llm: llm2, sandbox: vsb({ "README.md": "x" }) });
  const r2 = await runHarness(opts({ start: "lead", pair: single }), d2.deps);
  assert.equal(r2.status, "error");
  const partial = d2.records.find((m) => m.kind === "assistant" && m.content === "half an answer");
  assert.ok(partial, "partial streamed text was persisted");
  assert.equal(JSON.parse(partial.metaJson || "{}").partial, true);
});

test("RunControl.cancel aborts the signal passed to LLM calls and VM exec (immediate Stop)", async () => {
  const control = new RunControl();
  let execSignal: AbortSignal | undefined;
  class SigVm extends FakeVm {
    async exec(_cmd: string, o: ExecOptions = {}): Promise<ExecResult> {
      execSignal = o.signal;
      return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 1, timedOut: false };
    }
  }
  const sb = new SigVm({ "a.txt": "hi" }, () => ({}));
  const llm: HarnessDeps["llm"] = async (_plan, _onDelta, signal) => {
    assert.equal(signal, control.signal, "llm receives the RunControl signal");
    control.cancel();
    return llmOk({ toolCalls: [tc("run_command", { command: "make coffee" })] });
  };
  const { deps } = mkDeps({ llm, sandbox: sb, control });
  const r = await runHarness(opts({ start: "lead", prompt: "run it" }), deps);
  assert.equal(r.status, "cancelled");
  assert.equal(execSignal, control.signal);
  assert.equal(execSignal?.aborted, true, "exec observes the abort immediately");
});

test("long-session replay is capped with a rolling summary; workspace summary carries project excerpts", async () => {
  const many: ChatMessage[] = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));
  const { older, recent } = capReplayHistory(many);
  assert.deepEqual([older.length, recent.length], [24, 16]);
  assert.deepEqual(capReplayHistory(many.slice(0, 4)).older, []);
  const okFetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: "User asked about retries; changed src/retry.ts; tests pass." }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { headers: { "content-type": "application/json" } });
  const summary = await summarizeOlderHistory(okFetch as never, "k", "sidekick/model", older);
  assert.match(summary || "", /retries/);
  const built = await buildReplayHistory(okFetch as never, "k", "sidekick/model", many);
  assert.equal(built.length, 17);
  assert.match(String(built[0].content), /Summary of earlier conversation/);
  const built2 = await buildReplayHistory(async () => new Response('{"error":{"message":"down"}}', { status: 500 }) as never, "k", "m", many);
  assert.equal(built2.length, 16, "summary failure truncates to recent turns");

  const sb = vsb({
    "AGENTS.md": "# Rules\nAlways run the tests first.",
    "README.md": "# Demo\nBuild it with make.",
    "package.json": '{"name":"demo","scripts":{"test":"vitest"}}',
    "src/index.ts": "export {};",
  });
  const s = await workspaceSummary(sb, { repo: null } as never);
  assert.match(s, /Always run the tests first/);
  assert.match(s, /# Demo/);
  assert.match(s, /"name":"demo"/);
});

test("ShellSandbox quotes cwd and retries a failed boot instead of caching the failure", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "alb-cwd-"));
  try {
    const sb = new LocalShellSandbox(tmp);
    sb.setSeed({ files: [] });
    await sb.exec("pwd", { cwd: "my dir" });
    assert.ok(sb.commands.some((c) => c.includes("'my dir'")), `cwd segment single-quoted: ${sb.commands.join(" | ").slice(0, 300)}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const tmp2 = mkdtempSync(join(tmpdir(), "alb-boot-"));
  try {
    class FlakyBoot extends LocalShellSandbox {
      failBoot = true;
      bootAttempts = 0;
      override async rawExec(command: string, timeoutMs: number): Promise<ExecResult> {
        if (command.includes("ALB_READY")) this.bootAttempts++;
        if (this.failBoot && command.includes("ALB_READY")) {
          this.failBoot = false;
          throw new Error("boot exploded");
        }
        return super.rawExec(command, timeoutMs);
      }
    }
    const sb2 = new FlakyBoot(tmp2);
    sb2.setSeed({ files: [] });
    await assert.rejects(() => sb2.exec("true"), /boot exploded/);
    const ok = await sb2.exec("true");
    assert.equal(ok.exitCode, 0, "second exec retries the boot rather than re-throwing the cached failure");
    assert.ok(sb2.bootAttempts >= 2, `boot was re-attempted (attempts=${sb2.bootAttempts})`);
  } finally {
    rmSync(tmp2, { recursive: true, force: true });
  }
});

test("E2B re-ensures (resume/connect) and retries once when envd answers 502 mid-run", async () => {
  let connects = 0;
  let starts = 0;
  const okFrames = () => {
    const frames = [connectEnvelope({ event: { end: { exitCode: 0, exited: true } } }), connectEnvelope({}, 2)];
    const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
    let o = 0;
    for (const f of frames) { all.set(f, o); o += f.length; }
    return new Response(all, { headers: { "content-type": "application/connect+json" } });
  };
  const fakeFetch = async (url: string) => {
    if (url.includes("/connect") || url.includes("/resume")) { connects++; return Response.json({ sandboxID: "sbx9", envdAccessToken: "tok", domain: "e2b.app" }); }
    if (url.endsWith("/process.Process/Start")) {
      starts++;
      if (starts === 1) return new Response("bad gateway", { status: 502 });
      return okFrames();
    }
    return new Response("nope", { status: 404 });
  };
  const sb = new E2BSandbox("k", { sandboxId: "sbx9", fetch: fakeFetch as never });
  const r = await sb.exec("echo ok");
  assert.equal(r.exitCode, 0);
  assert.ok(connects >= 2, `re-ensured after 502 (connects=${connects})`);
  assert.ok(starts >= 3, `boot + command starts retried (starts=${starts})`);
});

test("coding Lead gets web_search/web_fetch when a search client is wired into the session", async () => {
  assert.ok(TOOL_DEFS.web_search && TOOL_DEFS.web_fetch);
  const { client, queries } = fakeSearch();
  const llm = scriptedLlm([
    (p) => { assert.equal(p.role, "lead"); assert.ok((p.body.tools as ToolDef[]).some((t) => t.function.name === "web_search")); return { toolCalls: [tc("web_search", { query: "albireo pricing" })] }; },
    () => ({ text: "Priced." }),
  ]);
  const { deps, records } = mkDeps({ llm: llm.fn, sandbox: vsb({ "README.md": "x" }), search: client });
  const r = await runHarness(opts({ start: "lead", prompt: "what does albireo cost now?" }), deps);
  assert.equal(r.status, "completed");
  assert.deepEqual(queries, ["albireo pricing"]);
  const tool = records.find((m) => m.kind === "tool")!;
  const meta = JSON.parse(tool.metaJson || "{}");
  assert.equal(meta.tool, "web_search");
  assert.ok(Array.isArray(meta.sources) && meta.sources.length > 0, "sources recorded for the client search group");
});
