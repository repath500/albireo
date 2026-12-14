// Workspace Chat Mode: a lightweight, non-coding Fusion chat loop. Same engine as the coding harness
// (gateway routing with SessionAffinity, reasoning effort, Sidekick policy, cache_control breakpoints,
// spend cap, Lead-only savings telemetry, pause / steer / stop) but no files, no VM, no delegation
// briefs and no diff sign-off. The only tools are `web_search` / `web_fetch`, and only when web search
// is not off; in "auto" the model decides, in "always" the prompt is searched before the first call.
import { decideRoute, leadDiagnosisBudget, type SessionAffinity } from "../gateway";
import { computeTelemetry } from "../telemetry";
import {
  buildLlmRequest, compactContext, contextChars, isContextLengthFailure, nextAffinity, truncateOldestTurns, type AccumulatedToolCall, type ChatMessage, type Dial, type Effort, type FusionRole,
  type HandoffReceipt, type LlmCallPlan, type LlmResult, type SpendGuard, type StreamDelta, type ToolDef,
} from "./fusion";
import type { HarnessResult, RecordInput, StoredMessage, UsageReport } from "./harness";
import { renderResults, toSourceRefs, WEB_TOOLS, type SearchClient, type SourceRef, type WebSearchMode } from "./search";
import { RunControl, type ControlCommand, type PairRef } from "./subagents";

export const CHAT_MAX_TOOL_STEPS = 5;
export const CHAT_MAX_CALLS_PER_STEP = 4;
export const CHAT_DEFAULT_TITLE = "New chat";
const SPEND_WAIT_MS = 30 * 60_000;

/** Session title from the first prompt: first line, whitespace collapsed, ~56 chars on a word boundary. */
export function autoTitle(prompt: string, max = 56): string {
  const line = String(prompt || "").replace(/```[\s\S]*?```/g, " ").split("\n").map((l) => l.trim()).find(Boolean) || "";
  const s = line.replace(/\s+/g, " ").replace(/^[#>*\-\s]+/, "").trim();
  if (!s) return CHAT_DEFAULT_TITLE;
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:–—-]+$/, "")}…`;
}

/** Byte-stable per (mode, day): the date changes at most once a day, so the prompt cache stays warm. */
export function chatSystemPrompt(webSearch: WebSearchMode, today: string): string {
  const lines = [
    "You are Albireo, a helpful, knowledgeable general-purpose assistant.",
    `Today's date is ${today}.`,
    "Answer clearly and concisely. Use Markdown (short paragraphs, lists, code blocks) when it helps; skip filler and preambles.",
  ];
  if (webSearch === "off") {
    lines.push("Web access is off for this chat: answer from your own knowledge and say so when something may be out of date.");
  } else {
    lines.push(
      "You have web_search and web_fetch tools. Use them only when needed: current events and news, recent or fast-changing facts, prices, releases, documentation, a specific URL, or when you need to verify something you are unsure of. Do not search for things you already know well (general knowledge, reasoning, writing, maths, code).",
      "Prefer one or two focused searches; use web_fetch to read a promising result or a link the user gave. Never invent URLs.",
      "When you use web results, cite sources inline as Markdown links, e.g. [Reuters](https://www.reuters.com/...), right after the claim they support.",
    );
    if (webSearch === "always") lines.push("For this chat, ground every answer in fresh web results; results for the user's latest message may already be provided.");
  }
  return lines.join("\n");
}

export interface ChatOptions {
  prompt: string;
  history: ChatMessage[];
  pair: PairRef;
  effort: Effort;
  dial: Dial;
  webSearch: WebSearchMode;
  /** Attach OpenRouter's built-in `plugins: [{ id: "web" }]` directly on Fusion turns when webSearch === "always". */
  useOpenRouterWebPlugin?: boolean;
  /** YYYY-MM-DD shown in the system prompt (defaults to today, UTC). */
  today?: string;
  telemetryPair?: { id: string; lead: string };
  baselineOverrides?: Record<string, string>;
  maxToolSteps?: number;
  compactBudgetChars?: number;
}

export interface ChatDeps {
  llm: (plan: LlmCallPlan, onDelta: (d: StreamDelta) => void | Promise<void>, signal?: AbortSignal) => Promise<LlmResult>;
  emit: (ev: Record<string, unknown>) => void | Promise<void>;
  record: (m: RecordInput) => Promise<StoredMessage>;
  control: RunControl;
  poll?: () => Promise<void>;
  spend: SpendGuard;
  onUsage?: (u: UsageReport) => void | Promise<void>;
  stopCheck?: () => Promise<string | null> | string | null;
  /** Web tools backend; null disables search regardless of mode. */
  search: SearchClient | null;
  route?: typeof decideRoute;
  pauseWaitMs?: number;
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const emptyReceipt = (status: HandoffReceipt["status"], summary = ""): HandoffReceipt => ({
  status, summary, diff_stat: { files: 0, added: 0, removed: 0 }, changed_files: [], test_summary: "", failing_tail: "", attempts: 0,
});

interface ToolOutcome {
  output: string;
  summary: string;
  ok: boolean;
  meta: Record<string, unknown>;
  sources: SourceRef[];
}

/** Runs one web tool call. Errors become tool output so the model can recover. */
export async function execWebTool(search: SearchClient, call: AccumulatedToolCall): Promise<ToolOutcome> {
  const name = call.function.name;
  const args = parseArgs(call.function.arguments);
  if (name === "web_search") {
    const query = String(args.query || "").trim().slice(0, 400);
    if (!query) return { output: "Error: query is required.", summary: "Search skipped (empty query)", ok: false, meta: { tool: name }, sources: [] };
    try {
      const { results, backend } = await search.search(query, typeof args.max_results === "number" ? args.max_results : 5);
      const sources = toSourceRefs(results);
      return {
        output: renderResults(query, results),
        summary: `Searched "${query}"`,
        ok: true,
        meta: { tool: name, query, backend, results: results.length, sources: results.map((r) => ({ title: r.title, url: r.url, domain: r.domain, snippet: r.snippet.slice(0, 240) })) },
        sources,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Search failed.";
      return { output: `Search failed: ${msg}`, summary: `Search failed: "${query}"`, ok: false, meta: { tool: name, query, error: msg }, sources: [] };
    }
  }
  if (name === "web_fetch") {
    const url = String(args.url || "").trim();
    try {
      const page = await search.fetchPage(url);
      const src: SourceRef = { title: page.title, url: page.url, domain: page.domain };
      return {
        output: `Page: ${page.title}\nURL: ${page.url}\n\n${page.text}${page.truncated ? "\n\n[truncated]" : ""}`,
        summary: `Read ${page.domain}`,
        ok: true,
        meta: { tool: name, url: page.url, title: page.title, chars: page.text.length, sources: [src] },
        sources: [src],
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Fetch failed.";
      return { output: `Fetch failed: ${msg}`, summary: `Could not read ${url.slice(0, 80)}`, ok: false, meta: { tool: name, url, error: msg }, sources: [] };
    }
  }
  return { output: `Error: tool ${name} is not available in chat.`, summary: `Unavailable tool ${name}`, ok: false, meta: { tool: name }, sources: [] };
}

export async function runChat(o: ChatOptions, d: ChatDeps): Promise<HarnessResult> {
  const route = d.route ?? decideRoute;
  const webOn = o.webSearch !== "off" && Boolean(d.search);
  const tools: ToolDef[] = webOn ? WEB_TOOLS : [];
  const today = o.today || new Date().toISOString().slice(0, 10);
  const system = chatSystemPrompt(webOn ? o.webSearch : "off", today);
  const maxToolSteps = Math.max(0, o.maxToolSteps ?? CHAT_MAX_TOOL_STEPS);
  const telemetryPair = o.telemetryPair || { id: o.pair.id, lead: o.pair.lead };
  const context: ChatMessage[] = [...o.history, { role: "user", content: o.prompt }];
  const sources: SourceRef[] = [];
  const addSources = (list: SourceRef[]) => {
    for (const s of list) if (s.url && !sources.some((x) => x.url === s.url)) sources.push(s);
  };

  let affinity: SessionAffinity | undefined;
  let status: HarnessResult["status"] = "completed";
  let error: string | null = null;
  let stopNote: string | null = null;
  let finalText = "";
  let step = 0;
  let toolRounds = 0;
  let searches = 0;

  const account = async (res: LlmResult, role: FusionRole, model: string, why: string, effort: Effort, breakpoints: number) => {
    const u = res.usage;
    const t = computeTelemetry({
      model, pairId: telemetryPair.id, pairLead: telemetryPair.lead,
      promptTokens: u.promptTokens, completionTokens: u.completionTokens, cachedTokens: u.cachedTokens,
      cacheWriteTokens: u.cacheWriteTokens, reasoningTokens: u.reasoningTokens, upstreamCostUsd: u.costUsd,
      baselineOverrides: o.baselineOverrides,
    });
    d.spend.add(t.costUsd);
    affinity = nextAffinity(affinity, { role, model, promptTokens: u.promptTokens, completionTokens: u.completionTokens, reason: why }, leadDiagnosisBudget(o.dial));
    await d.onUsage?.({ role, model, reason: `chat:${why}`, usage: u, telemetry: t, ms: res.ms, subagentId: null, ok: res.ok });
    return {
      turnCounted: true, promptTokens: t.inputTokens, completionTokens: t.outputTokens, cachedTokens: t.cacheReadTokens,
      cacheWriteTokens: t.cacheWriteTokens, reasoningTokens: t.reasoningTokens, costUsd: t.costUsd ?? 0, baselineUsd: t.baselineUsd,
      savedUsd: t.savedUsd, latencyMs: res.ms, ttftMs: res.ttftMs, effort, cacheBreakpoints: breakpoints,
    };
  };

  const waitPaused = async (maxMs: number) => {
    await d.emit({ type: "paused", reason: d.control.pauseReason || "user", spentUsd: d.spend.spentUsd, capUsd: d.spend.capUsd });
    const ok = await d.control.waitWhilePaused(d.poll, maxMs);
    if (ok) await d.emit({ type: "resumed" });
    return ok;
  };

  const runTools = async (calls: AccumulatedToolCall[], role: FusionRole, model: string, reason: string, metaPending: Record<string, unknown> | null) => {
    const run = calls.slice(0, CHAT_MAX_CALLS_PER_STEP);
    await d.emit({ type: "search", phase: "start", queries: run.map((c) => parseArgs(c.function.arguments).query || parseArgs(c.function.arguments).url || "") });
    const outs = await Promise.all(run.map((c) => execWebTool(d.search!, c)));
    let pending = metaPending;
    for (let i = 0; i < run.length; i++) {
      const out = outs[i];
      if (run[i].function.name === "web_search") searches++;
      addSources(out.sources);
      await d.record({ kind: "tool", role, model, reason, content: out.summary, meta: { ...out.meta, ok: out.ok, ...(pending || {}) } });
      pending = null;
      context.push({ role: "tool", tool_call_id: run[i].id, content: out.output });
    }
    for (const c of calls.slice(CHAT_MAX_CALLS_PER_STEP)) context.push({ role: "tool", tool_call_id: c.id, content: "Skipped: too many parallel calls in one step." });
    await d.emit({ type: "search", phase: "end", sources: sources.slice(0, 12) });
  };

  // "always": when using OpenRouter's built-in web plugin directly on the Fusion turn, skip the extra
  // pre-search round-trip (OpenRouter grounds the first Fusion turn directly and returns annotations).
  const nativeAlwaysWeb = webOn && o.webSearch === "always" && Boolean(o.useOpenRouterWebPlugin);
  if (webOn && o.webSearch === "always" && !nativeAlwaysWeb) {
    const id = "auto_search_0";
    const call: AccumulatedToolCall = { id, type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: o.prompt.slice(0, 300), max_results: 5 }) } };
    context.push({ role: "assistant", content: null, tool_calls: [call] });
    await runTools([call], "lead", o.pair.lead, "auto_search", null);
  }

  let role: FusionRole | null = null;
  let reason = "boundary_lead";
  for (;;) {
    await d.poll?.();
    if (d.control.cancelled) { status = "cancelled"; break; }
    if (d.control.paused) {
      if (!(await waitPaused(d.pauseWaitMs ?? SPEND_WAIT_MS))) {
        status = d.control.cancelled ? "cancelled" : "paused";
        stopNote = d.control.cancelled ? null : "Paused: no resume within the wait window. Send a message to continue.";
        break;
      }
    }
    for (const s of d.control.takeSteers()) {
      context.push({ role: "user", content: `[User steering — apply this now]\n${s}` });
      await d.record({ kind: "steer", role: role || "lead", model: null, reason: "user_steer", content: s, meta: { target: "chat" } });
    }
    if (d.control.takePromote()) { role = "lead"; reason = "user_promote"; }
    if (d.spend.exceeded) {
      d.control.pause("spend_cap");
      await d.record({ kind: "notice", role: null, model: null, reason: "spend_cap", content: `Paused at the $${(d.spend.capUsd ?? 0).toFixed(2)} spend cap ($${d.spend.spentUsd.toFixed(4)} spent). Approve to continue.`, meta: { spentUsd: d.spend.spentUsd, capUsd: d.spend.capUsd } });
      const ok = await waitPaused(d.pauseWaitMs ?? SPEND_WAIT_MS);
      if (!ok || d.spend.exceeded) {
        status = d.control.cancelled ? "cancelled" : "paused";
        stopNote = d.control.cancelled ? null : `Paused at the spend cap ($${d.spend.spentUsd.toFixed(4)} of $${(d.spend.capUsd ?? 0).toFixed(2)}). Approve & Continue to keep going.`;
        if (d.control.paused) d.control.resume();
        break;
      }
      continue;
    }
    const extStop = d.stopCheck ? await d.stopCheck() : null;
    if (extStop) { stopNote = extStop; status = "stopped"; break; }

    // The first turn is routed by the gateway router (simple chat → fast Sidekick; hard → Lead); tool
    // continuations stay on the same model so its prompt cache stays warm.
    if (!role) {
      const dec = route(context, o.pair, o.effort, o.dial, affinity);
      role = dec.role === "sidekick" ? "sidekick" : "lead";
      reason = dec.reason;
    } else if (step > 0 && reason !== "user_promote") reason = "tool_continuation";

    const comp = compactContext(context, { budgetChars: o.compactBudgetChars ?? 400_000 });
    if (comp.compacted) {
      context.splice(0, context.length, ...comp.messages);
      await d.emit({ type: "compacted", role, count: comp.compacted });
    }

    const allowTools = tools.length > 0 && toolRounds < maxToolSteps;
    const mkPlan = (r: FusionRole, model: string) => {
      const plan = buildLlmRequest({
        role: r, model, requestedEffort: o.effort, system, tools, messages: context,
        ...(nativeAlwaysWeb && step === 0 ? { webPlugin: { maxResults: 5 } } : {}),
      });
      if (!tools.length) {
        delete plan.body.tools;
        delete plan.body.tool_choice;
        delete plan.body.parallel_tool_calls;
      } else if (!allowTools) plan.body.tool_choice = "none";
      return plan;
    };
    let usedRole: FusionRole = role;
    let model = role === "lead" ? o.pair.lead : o.pair.sidekick;
    let usedReason = reason;
    let plan = mkPlan(usedRole, model);
    await d.emit({ type: "step", step, role: usedRole, model, reason: usedReason, effort: plan.effort, cacheBreakpoints: plan.cacheBreakpoints, affinity, chat: true });
    let turnText = "";
    const onDelta = (dl: StreamDelta) => {
      if (dl.kind === "text") turnText += dl.text;
      return d.emit({ type: "delta", step, role: usedRole, model, kind: dl.kind, text: dl.text, ...(dl.name ? { name: dl.name } : {}) });
    };
    let res = await d.llm(plan, onDelta, d.control.signal);
    let meta = await account(res, usedRole, model, usedReason, plan.effort, plan.cacheBreakpoints);

    // Context-length rejection: shrink the replayed history and retry this turn once.
    if (!res.ok && isContextLengthFailure(res)) {
      const before = contextChars(context);
      let shrunk = compactContext(context, { budgetChars: Math.max(30_000, Math.floor((o.compactBudgetChars ?? 400_000) * 0.35)), keepRecent: 6 }).messages;
      if (contextChars(shrunk) >= before * 0.9) shrunk = truncateOldestTurns(shrunk, 6);
      if (contextChars(shrunk) < before) {
        context.splice(0, context.length, ...shrunk);
        await d.emit({ type: "compacted", role: usedRole, count: before - contextChars(shrunk) });
        plan = mkPlan(usedRole, model);
        turnText = "";
        res = await d.llm(plan, onDelta, d.control.signal);
        meta = await account(res, usedRole, model, usedReason, plan.effort, plan.cacheBreakpoints);
      }
    }

    if (!res.ok && usedRole === "sidekick" && res.failure && res.failure !== "aborted" && o.pair.lead !== o.pair.sidekick) {
      if (turnText.trim()) {
        await d.record({ kind: "assistant", role: usedRole, model, reason: usedReason, content: turnText.trim(), meta: { ...meta, partial: true, chat: true } }).catch(() => null);
        turnText = "";
      }
      usedRole = "lead";
      role = "lead";
      model = o.pair.lead;
      usedReason = `fallback:${res.failure}`;
      plan = mkPlan("lead", model);
      await d.emit({ type: "step", step, role: usedRole, model, reason: usedReason, effort: plan.effort, cacheBreakpoints: plan.cacheBreakpoints, affinity, chat: true });
      res = await d.llm(plan, onDelta, d.control.signal);
      meta = await account(res, usedRole, model, usedReason, plan.effort, plan.cacheBreakpoints);
    }

    if (!res.ok) {
      if (res.failure === "aborted" || d.control.cancelled) status = "cancelled";
      else { status = "error"; error = res.error || "Model call failed."; }
      if (turnText.trim()) {
        await d.record({ kind: "assistant", role: usedRole, model, reason: usedReason, content: turnText.trim(), meta: { ...meta, partial: true, chat: true } }).catch(() => null);
      }
      break;
    }
    step++;
    if (res.annotations?.length) {
      addSources(res.annotations.map((a) => ({ title: a.title, url: a.url, domain: a.domain })));
      if (nativeAlwaysWeb && searches === 0) searches++;
    }
    const text = res.text.trim();
    const calls = allowTools ? res.toolCalls.filter((c) => c.function.name === "web_search" || c.function.name === "web_fetch") : [];

    if (!calls.length) {
      finalText = text;
      const shown = sources.slice(0, 12);
      await d.record({
        kind: "assistant", role: usedRole, model, reason: usedReason, content: text || "(no response)",
        meta: { ...meta, chat: true, webSearch: o.webSearch, searches, ...(shown.length ? { sources: shown } : {}) },
      });
      break;
    }

    context.push({ role: "assistant", content: text || null, tool_calls: calls });
    let metaPending: Record<string, unknown> | null = meta;
    if (text) {
      await d.record({ kind: "assistant", role: usedRole, model, reason: usedReason, content: text, meta: { ...meta, interim: true, chat: true } });
      metaPending = null;
    }
    await runTools(calls, usedRole, model, usedReason, metaPending);
    toolRounds++;
    if (d.control.cancelled) { status = "cancelled"; break; }
  }

  if (stopNote) await d.record({ kind: "notice", role: null, model: null, reason: status, content: stopNote, meta: null });
  if (error) await d.record({ kind: "error", role: null, model: null, reason: null, content: error, meta: null });
  return { status, finalText, receipt: emptyReceipt(status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed", finalText.slice(0, 400)), error, stopNote, steps: step };
}

export interface ChatSession {
  control: RunControl;
  apply: (cmd: ControlCommand) => Promise<boolean>;
  run: () => Promise<HarnessResult>;
}

/** A live chat run: the same control surface as a coding session (pause / resume / steer / stop / spend). */
export function createChatSession(o: ChatOptions, d: Omit<ChatDeps, "control">): ChatSession {
  const control = new RunControl();
  const apply = async (cmd: ControlCommand): Promise<boolean> => {
    if (cmd.subagentId) return false;
    switch (cmd.action) {
      case "pause": control.pause("user"); return true;
      case "resume": control.resume(); return true;
      case "steer": control.steer(cmd.text || ""); return true;
      case "promote": control.requestPromote(); return true;
      case "cancel":
      case "kill": control.cancel(); return true;
      case "approve_spend":
        d.spend.approve(typeof cmd.usd === "number" ? cmd.usd : undefined);
        if (control.pauseReason === "spend_cap") control.resume();
        return true;
      case "set_spend_cap":
        d.spend.setCap(typeof cmd.usd === "number" ? cmd.usd : null);
        if (!d.spend.exceeded && control.pauseReason === "spend_cap") control.resume();
        return true;
      case "set_concurrency":
        return true;
      default:
        return false;
    }
  };
  return { control, apply, run: () => runChat(o, { ...d, control }) };
}
