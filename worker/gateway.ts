// Albireo Fusion Gateway: /v1/models, /v1/chat/completions (OpenAI), and /v1/messages (Anthropic / Claude Code).
import { EFFORTS, PAIRS, findSkyModel, resolvePairKey, sidekickPolicy, supportsExplicitCacheControl } from "./catalog";
import {
  absorbSseLine, computeTelemetry, emptyUsage, parseBaselineEnv, routeHeader, TELEMETRY_EXPOSE_HEADERS,
  telemetryHeaders, telemetrySseComment, usageFromRaw, usageFromSse, sseDataHasUsableOutput, sseDataIsError,
  type CallTelemetry, type UpstreamUsage,
} from "./telemetry";
import { chargeOrbitUsage, incrementOrbitMira, orbitSpendableBalance } from "./orbit/db";
import { isMiraPair } from "./orbit/types";
import { PAID_PLANS } from "./plans";

export interface GatewayEnv {
  EUR_USD?: string;
  DB: D1Database;
  ENCRYPTION_KEY: string;
  BETTER_AUTH_URL: string;
  OPENROUTER_API_KEY?: string;
  ALLOW_PLATFORM_KEY_PAID?: string; // only set in local benchmark harness
  TELEMETRY_BASELINES?: string; // JSON {pairId: modelId}; see worker/telemetry.ts
}

export interface RouteDecision {
  pairId: string;
  role: "lead" | "sidekick";
  model: string;
  reason:
    | "boundary_lead"
    | "boundary_sidekick"
    | "exploration_lead"
    | "lead_diagnosis"
    | "tool_continuation"
    | "stumble_escalation"
    | "stall_escalation"
    | "spin_escalation"
    | "sidekick_fallback"
    | "sidekick_budget"
    | "cache_guard_hold";
  effort: "low" | "medium" | "high";
}

/* ---------- Isolate-level LRU caches (cut pre-flight D1 latency to < 1 ms & preserve warm prompt caches) ---------- */
interface AuthCacheEntry {
  keyId: string;
  userId: string;
  openRouterKey: string | null;
  vmId: string | null;
  plan: string;
  expiresAt: number;
}
export interface SessionAffinity {
  role: "lead" | "sidekick";
  model: string;
  approxTokens: number;
  warmUntil: number;
  /** Remaining read-only diagnostic turns owned by an escalated Lead before handing back. */
  leadDiagnosisRemaining?: number;
}

const AUTH_CACHE = new Map<string, AuthCacheEntry>();
const SESSION_CACHE = new Map<string, SessionAffinity>();
const AUTH_CACHE_TTL_MS = 5_000; // revocation propagates across isolates within seconds, not half a minute
const SESSION_CACHE_TTL_MS = 5 * 60_000; // matches Anthropic / OpenAI 5-min ephemeral prefix TTL
const MAX_CACHE_ENTRIES = 500;

function lruSet<K, V>(map: Map<K, V>, k: K, v: V) {
  if (map.has(k)) map.delete(k);
  map.set(k, v);
  if (map.size > MAX_CACHE_ENTRIES) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
}

export function invalidateAuthCacheForUser(userId: string) {
  for (const [k, v] of AUTH_CACHE) {
    if (v.userId === userId) AUTH_CACHE.delete(k);
  }
}

const json = (data: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      ...extraHeaders,
    },
  });

const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function decryptSecret(
  env: GatewayEnv,
  ciphertextB64: string,
  ivB64: string,
  aad: string,
): Promise<string> {
  const key = await crypto.subtle.importKey("raw", unb64(env.ENCRYPTION_KEY), "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(ivB64), additionalData: new TextEncoder().encode(aad) },
    key,
    unb64(ciphertextB64),
  );
  return new TextDecoder().decode(plain);
}

/* ---------- Boundary & Stumble Fusion Router ---------- */
// Matches genuine command/test failures without false-positiving on "0 tests failed" or bun "0 fail".
const ERROR_RE =
  /(?:exit (?:code|status):?\s*[1-9]|"exit_code"\s*:\s*[1-9]|exited with code [1-9]|command failed|traceback \(most recent|syntaxerror|typeerror|referenceerror|assertionerror|cannot find module|compilation failed|build failed|\b[1-9]\d*\s+tests?\s+failed\b|\b[1-9]\d*\s+failed\b|\b[1-9]\d*\s+fail\b|error\[E\d+\]|(?:^|\n)panic:\s|(?:^|\n)--- FAIL:)/i;
const ARCH_RE =
  /\b(architect\w*|design|plan|security|auth\w*|migration|schema|concurrency|race condition|deadlock|refactor.*across|debug.*why|root cause|review.*diff|optimi[sz]e.*latency|threat model|distributed)\b/i;
// Read/search/glob tool outputs contain arbitrary source code (e.g. `throw new TypeError`),
// so we never run ERROR_RE on their content — only trust explicit `is_error: true`.
const READ_ONLY_TOOL_RE =
  /^(read|read_file|view_file|cat|grep|grep_search|ripgrep|rg|glob|find|find_by_name|list_dir|ls|search_files|web_?fetch|web_?search|notebook_?read)$/i;
const EDIT_TOOL_RE =
  /^(edit|multiedit|write|str_replace_editor|str_replace_based_edit_tool|apply_patch|write_file|edit_file|replace_in_file|create_file|patch|search_replace)$/i;
const SYS_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;

function stripSystemReminders(text: string): string {
  return text.replace(SYS_REMINDER_RE, "").trim();
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
          if (typeof p.content === "string") return p.content;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function buildToolNameMap(list: Record<string, unknown>[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of list) {
    if (m.role !== "assistant") continue;
    // OpenAI Chat: tool_calls[].{ id, function.name }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls as Record<string, unknown>[]) {
        const id = typeof tc?.id === "string" ? tc.id : "";
        const fn = tc?.function as Record<string, unknown> | undefined;
        const name = typeof fn?.name === "string" ? fn.name : "";
        if (id && name) map.set(id, name);
      }
    }
    // Anthropic Messages: content[].{ type: "tool_use", id, name }
    if (Array.isArray(m.content)) {
      for (const b of m.content as Record<string, unknown>[]) {
        if (b && (b.type === "tool_use" || b.type === "server_tool_use") && typeof b.id === "string" && typeof b.name === "string") {
          map.set(b.id, b.name);
        }
      }
    }
  }
  return map;
}

function isErrorText(txt: string): boolean {
  const win = 4096;
  if (txt.length <= 2 * win) return ERROR_RE.test(txt);
  return ERROR_RE.test(txt.slice(0, win)) || ERROR_RE.test(txt.slice(-win));
}

function isToolResultMessage(
  msg: Record<string, unknown>,
  toolNames: Map<string, string>,
): { isTool: boolean; isError: boolean; allReadOnly: boolean } {
  if (msg.role === "tool" || msg.role === "function") {
    const toolId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
    const toolName = (typeof msg.name === "string" ? msg.name : "") || toolNames.get(toolId) || "";
    if (toolName && READ_ONLY_TOOL_RE.test(toolName)) {
      return { isTool: true, isError: false, allReadOnly: true };
    }
    return { isTool: true, isError: isErrorText(extractText(msg.content)), allReadOnly: false };
  }
  if (msg.role === "user" && Array.isArray(msg.content)) {
    const toolResults = msg.content.filter(
      (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "tool_result",
    ) as Record<string, unknown>[];
    if (toolResults.length > 0) {
      let allReadOnly = true;
      const hasErr = toolResults.some((b) => {
        if (b.is_error === true) return true;
        const toolId = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
        const toolName = toolNames.get(toolId) || "";
        if (toolName && READ_ONLY_TOOL_RE.test(toolName)) return false;
        allReadOnly = false;
        return isErrorText(extractText(b.content));
      });
      return { isTool: true, isError: hasErr, allReadOnly };
    }
  }
  return { isTool: false, isError: false, allReadOnly: false };
}

function assistantCalledEdit(msg: Record<string, unknown>): boolean {
  if (msg.role !== "assistant") return false;
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls as Record<string, unknown>[]) {
      const fn = tc?.function as Record<string, unknown> | undefined;
      if (typeof fn?.name === "string" && EDIT_TOOL_RE.test(fn.name)) return true;
    }
  }
  if (Array.isArray(msg.content)) {
    for (const b of msg.content as Record<string, unknown>[]) {
      if (b && (b.type === "tool_use" || b.type === "server_tool_use") && typeof b.name === "string" && EDIT_TOOL_RE.test(b.name)) {
        return true;
      }
    }
  }
  return false;
}

function parseArgsObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { input: raw };
    }
  }
  return {};
}

function extractToolCalls(msg: Record<string, unknown>): Array<{ name: string; args: Record<string, unknown> }> {
  if (msg.role !== "assistant") return [];
  const out: Array<{ name: string; args: Record<string, unknown> }> = [];
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls as Record<string, unknown>[]) {
      const fn = tc?.function as Record<string, unknown> | undefined;
      if (typeof fn?.name === "string" && fn.name) {
        out.push({ name: fn.name, args: parseArgsObject(fn.arguments) });
      }
    }
  }
  if (Array.isArray(msg.content)) {
    for (const b of msg.content as Record<string, unknown>[]) {
      if (b && (b.type === "tool_use" || b.type === "server_tool_use") && typeof b.name === "string" && b.name) {
        out.push({ name: b.name, args: parseArgsObject(b.input) });
      }
    }
  }
  return out;
}

function editTargetKey(args: Record<string, unknown>): string {
  let path = "";
  for (const k of ["file_path", "path", "filename", "target_file", "file"]) {
    if (typeof args[k] === "string" && args[k]) {
      path = args[k] as string;
      break;
    }
  }
  if (!path) return "";
  let hunk = "";
  for (const k of ["old_string", "old_str", "search"]) {
    if (typeof args[k] === "string" && args[k]) {
      hunk = (args[k] as string).trim().split("\n")[0].slice(0, 120);
      break;
    }
  }
  return `${path}\0${hunk}`;
}

function readTargetKey(name: string, args: Record<string, unknown>): string {
  let target = "";
  for (const k of ["file_path", "path", "filename", "target_file", "file", "pattern", "query", "glob", "url"]) {
    if (typeof args[k] === "string" && args[k]) {
      target = args[k] as string;
      break;
    }
  }
  if (!target) return "";
  let span = "";
  for (const k of ["offset", "start_line", "StartLine", "line_start", "limit", "end_line", "EndLine"]) {
    if (args[k] !== undefined && args[k] !== null) {
      span += `${k}=${String(args[k])};`;
    }
  }
  return `${name.toLowerCase()}\0${target}\0${span}`;
}

export function leadDiagnosisBudget(dial: "eco" | "balanced" | "max"): number {
  return dial === "max" ? 3 : dial === "eco" ? 1 : 2;
}

function isLeadBoundaryPrompt(
  promptText: string,
  isFirstTurn: boolean,
  effort: "low" | "medium" | "high",
  dial: "eco" | "balanced" | "max",
): boolean {
  const charThreshold = dial === "eco" ? 1400 : dial === "max" || isFirstTurn ? 300 : 700;
  return (
    (dial === "max" && isFirstTurn) ||
    (dial !== "eco" && ARCH_RE.test(promptText)) ||
    promptText.length > charThreshold ||
    (effort === "high" && isFirstTurn && dial !== "eco")
  );
}

export function decideRoute(
  messages: unknown[],
  pair: { id: string; lead: string; sidekick: string },
  effort: "low" | "medium" | "high",
  dial: "eco" | "balanced" | "max" = "balanced",
  prevSess?: Pick<SessionAffinity, "role" | "model" | "leadDiagnosisRemaining">,
): RouteDecision {
  const list = (Array.isArray(messages) ? messages : []).filter(
    (m): m is Record<string, unknown> => Boolean(m && typeof m === "object"),
  );
  if (list.length === 0) {
    return { pairId: pair.id, role: "lead", model: pair.lead, reason: "boundary_lead", effort };
  }

  const toolNames = buildToolNameMap(list);
  const last = list[list.length - 1];
  const lastTool = isToolResultMessage(last, toolNames);

  // Locate the most recent human user prompt (skipping Anthropic tool_result user wrappers).
  let lastHumanIdx = -1;
  let humanCount = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i].role === "user" && !isToolResultMessage(list[i], toolNames).isTool) {
      lastHumanIdx = i;
      humanCount++;
    }
  }

  // Track edits and redundant reads within the current task slice.
  const taskSlice = lastHumanIdx >= 0 ? list.slice(lastHumanIdx + 1) : list;
  const recentEdits: string[] = [];
  let readsSinceEdit: string[] = [];
  let lastAssistantEdited = false;
  for (const m of taskSlice) {
    if (m.role !== "assistant") continue;
    lastAssistantEdited = false;
    for (const tc of extractToolCalls(m)) {
      if (EDIT_TOOL_RE.test(tc.name)) {
        lastAssistantEdited = true;
        readsSinceEdit = [];
        const ek = editTargetKey(tc.args);
        if (ek) recentEdits.push(ek);
      } else if (READ_ONLY_TOOL_RE.test(tc.name)) {
        const rk = readTargetKey(tc.name, tc.args);
        if (rk) readsSinceEdit.push(rk);
      }
    }
  }

  // 1a. Edit-loop detection (matching Go: >= 3 edits to the same file+hunk in last 8 edits).
  const editCounts = new Map<string, number>();
  let maxSameHunkEdits = 0;
  for (const ek of recentEdits.slice(-8)) {
    const c = (editCounts.get(ek) || 0) + 1;
    editCounts.set(ek, c);
    if (c > maxSameHunkEdits) maxSameHunkEdits = c;
  }
  if (maxSameHunkEdits >= 3) {
    return { pairId: pair.id, role: "lead", model: pair.lead, reason: "stumble_escalation", effort };
  }

  // 1b. Redundant-read stall detection: reading the exact same file/range or query repeatedly
  // without an intervening edit signals the agent is stuck.
  const readCounts = new Map<string, number>();
  let maxSameRead = 0;
  for (const rk of readsSinceEdit) {
    const c = (readCounts.get(rk) || 0) + 1;
    readCounts.set(rk, c);
    if (c > maxSameRead) maxSameRead = c;
  }
  let consecutiveSameRead = 0;
  if (readsSinceEdit.length > 0) {
    const tail = readsSinceEdit[readsSinceEdit.length - 1];
    for (let i = readsSinceEdit.length - 1; i >= 0 && readsSinceEdit[i] === tail; i--) {
      consecutiveSameRead++;
    }
  }
  if (maxSameRead >= 3 || consecutiveSameRead >= 2) {
    return { pairId: pair.id, role: "lead", model: pair.lead, reason: "stall_escalation", effort };
  }

  // 1c. Tool error stumble detection: look across recent 4 turns for tool errors.
  // Matches Go: Eco requires repeated errors (>= 2); Balanced/Max escalate on first hard error.
  let recentErrors = 0;
  for (const m of list.slice(-4)) {
    const t = isToolResultMessage(m, toolNames);
    if (t.isError) recentErrors++;
  }
  if (recentErrors >= 2 || (lastTool.isError && dial !== "eco")) {
    return { pairId: pair.id, role: "lead", model: pair.lead, reason: "stumble_escalation", effort };
  }

  // 2. Tool continuation: check Post-Escalation Lead Ownership, Exploration Stickiness & Spin Guard.
  if (lastTool.isTool) {
    // 2a. Post-escalation Lead diagnosis ownership: if the Lead was escalated to diagnose a failure
    // or stall and requested a read-only tool, keep the Lead in control so it actually sees the
    // requested file instead of handing it back to the Sidekick.
    if (
      prevSess &&
      prevSess.role === "lead" &&
      (prevSess.leadDiagnosisRemaining ?? 0) > 0 &&
      !lastAssistantEdited &&
      lastTool.allReadOnly
    ) {
      return { pairId: pair.id, role: "lead", model: pair.lead, reason: "lead_diagnosis", effort };
    }

    // Stateless fallback for cold isolates: if the previous tool turn before this assistant read
    // was a tool error (which escalated to the Lead on Balanced/Max), keep the Lead on the
    // resulting read-only tool output so it finishes its diagnosis.
    if (dial !== "eco" && !lastAssistantEdited && lastTool.allReadOnly) {
      let idx = list.length - 1;
      while (idx >= 0 && isToolResultMessage(list[idx], toolNames).isTool) idx--;
      if (idx >= 0 && list[idx].role === "assistant") idx--;
      if (idx >= 0 && isToolResultMessage(list[idx], toolNames).isError) {
        return { pairId: pair.id, role: "lead", model: pair.lead, reason: "lead_diagnosis", effort };
      }
    }

    if (lastHumanIdx >= 0) {
      const subSlice = taskSlice;
      const hasEdited = subSlice.some(assistantCalledEdit);
      let assistantTurns = 0;
      for (const m of subSlice) {
        if (m.role === "assistant") assistantTurns++;
      }
      const humanPrompt = stripSystemReminders(extractText(list[lastHumanIdx].content));
      const startedOnLead = isLeadBoundaryPrompt(humanPrompt, humanCount <= 1, effort, dial);

      // 2b. Exploration-phase Lead stickiness: when a hard task starts on the Lead and the Lead
      // has only run read/search tools so far (no edit yet), keep the Lead in control for up to
      // 2 exploration turns (4 on max) so the Lead actually sees the code before diagnosing/editing.
      const maxExploreTurns = dial === "max" ? 4 : dial === "balanced" ? 2 : 0;
      if (startedOnLead && !hasEdited && lastTool.allReadOnly && assistantTurns <= maxExploreTurns) {
        return { pairId: pair.id, role: "lead", model: pair.lead, reason: "exploration_lead", effort };
      }

      // 2c. Progress-aware spin guard: escalate early when exploration runs with zero edits
      // (4 turns on balanced, 3 on max, 6 on eco), or periodically on long loops (every 5th/3rd/7th).
      const zeroEditLimit = dial === "max" ? 3 : dial === "balanced" ? 4 : 6;
      const spinInterval = dial === "max" ? 3 : dial === "balanced" ? 5 : 7;
      if (
        !hasEdited &&
        assistantTurns >= zeroEditLimit &&
        (assistantTurns === zeroEditLimit || (assistantTurns - zeroEditLimit) % spinInterval === 0)
      ) {
        return { pairId: pair.id, role: "lead", model: pair.lead, reason: "spin_escalation", effort };
      }
      if (assistantTurns >= spinInterval && assistantTurns % spinInterval === 0) {
        return { pairId: pair.id, role: "lead", model: pair.lead, reason: "spin_escalation", effort };
      }
    }
    return { pairId: pair.id, role: "sidekick", model: pair.sidekick, reason: "tool_continuation", effort };
  }

  // 3. New user prompt boundary tuned by Eco / Balanced / Max dial.
  // Strip Claude Code <system-reminder> blocks and count only real human user turns (not tool_result wrappers).
  const promptText = stripSystemReminders(extractText(last.content));
  const isFirstTurn = humanCount <= 1;
  if (isLeadBoundaryPrompt(promptText, isFirstTurn, effort, dial)) {
    return { pairId: pair.id, role: "lead", model: pair.lead, reason: "boundary_lead", effort };
  }

  return { pairId: pair.id, role: "sidekick", model: pair.sidekick, reason: "boundary_sidekick", effort };
}

/* ---------- Auth & Pair Resolution ---------- */
function extractApiKey(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const xKey = req.headers.get("x-api-key");
  return xKey ? xKey.trim() : null;
}

export async function resolvePairForUser(
  env: GatewayEnv,
  userId: string,
  requestedModel: string,
): Promise<{
  id: string;
  lead: string;
  sidekick: string;
  defaultEffort: "low" | "medium" | "high";
  dial: "eco" | "balanced" | "max";
} | null> {
  const { key, skySlug, inlineSky } = resolvePairKey(requestedModel);
  if (inlineSky) {
    return { id: requestedModel, lead: inlineSky.lead, sidekick: inlineSky.sidekick, defaultEffort: "medium", dial: "balanced" };
  }
  if (key === "sky" && skySlug) {
    const saved = await env.DB.prepare(
      `SELECT leadModel, sidekickModel, dial, effort FROM sky_pair WHERE userId = ? AND slug = ?`,
    ).bind(userId, skySlug).first<{ leadModel: string; sidekickModel: string; dial: string; effort: string }>();
    if (!saved) return null;
    const eff = EFFORTS.has(saved.effort) ? (saved.effort as "low" | "medium" | "high") : "medium";
    const dial = (saved.dial === "eco" || saved.dial === "max" ? saved.dial : "balanced") as "eco" | "balanced" | "max";
    return { id: `sky/${skySlug}`, lead: saved.leadModel, sidekick: saved.sidekickModel, defaultEffort: eff, dial };
  }
  if (key === "sky") {
    const row = await env.DB.prepare(
      `SELECT leadModel, sidekickModel, effort FROM custom_pair WHERE userId = ?`,
    ).bind(userId).first<{ leadModel: string; sidekickModel: string; effort: string }>();
    if (!row) {
      return {
        id: "albireo/sky",
        lead: PAIRS.vega.lead,
        sidekick: PAIRS.vega.sidekick,
        defaultEffort: "medium",
        dial: "balanced",
      };
    }
    const eff = EFFORTS.has(row.effort) ? (row.effort as "low" | "medium" | "high") : "medium";
    return { id: "albireo/sky", lead: row.leadModel, sidekick: row.sidekickModel, defaultEffort: eff, dial: "balanced" };
  }
  const preset = PAIRS[key];
  if (!preset) return null;
  return { id: preset.id, lead: preset.lead, sidekick: preset.sidekick, defaultEffort: "medium", dial: "balanced" };
}

interface UsageEntry {
  userId: string;
  keyId: string | null;
  orbitVmId?: string | null;
  orbitHigher?: boolean;
  orbitEstimateUsd?: number;
  pair: string;
  role: string;
  model: string;
  reason: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  ttftMs?: number | null;
  status: number;
  pairLead?: string | null;
  telemetry?: CallTelemetry;
  provider?: string | null;
  generationId?: string | null;
  costUsd?: number | null;
  latencyMs?: number | null;
  finishReason?: string | null;
  fallback?: string | null;
}

function telemetryFor(env: GatewayEnv, entry: UsageEntry): CallTelemetry {
  return computeTelemetry({
    model: entry.model, pairId: entry.pair, pairLead: entry.pairLead,
    promptTokens: entry.promptTokens, completionTokens: entry.completionTokens,
    cachedTokens: entry.cachedTokens, cacheWriteTokens: entry.cacheWriteTokens,
    reasoningTokens: entry.reasoningTokens, upstreamCostUsd: entry.costUsd,
    baselineOverrides: parseBaselineEnv(env.TELEMETRY_BASELINES),
  });
}

async function logUsage(env: GatewayEnv, entry: UsageEntry): Promise<{ covered: boolean; uncoveredUsd: number } | null> {
  const measuredCost = typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd) ? entry.costUsd : 0;
  const chargeCost = measuredCost > 0
    ? measuredCost
    : entry.orbitHigher && entry.status >= 200 && entry.status < 300
      ? entry.orbitEstimateUsd ?? 0
      : 0;
  let settlement: { covered: boolean; uncoveredUsd: number } | null = null;
  if (entry.orbitHigher && chargeCost > 0) {
    try {
      settlement = await chargeOrbitUsage(env.DB, entry.userId, chargeCost);
      if (!settlement.covered) {
        console.error("orbit allowance race left uncovered upstream cost", { userId: entry.userId, uncoveredUsd: settlement.uncoveredUsd });
      }
    } catch (err) {
      console.error("orbit usage charge failed", err);
    }
  }
  try {
    const t = entry.telemetry ?? telemetryFor(env, entry);
    await env.DB.prepare(
      `INSERT INTO usage_log (id, userId, keyId, pair, role, model, reason, promptTokens, completionTokens,
         cachedTokens, reasoningTokens, ttftMs, status,
         provider, generationId, costUsd, latencyMs, finishReason, fallback, createdAt,
         cacheWriteTokens, uncachedInputTokens, inputUsd, outputUsd, cacheReadUsd, cacheWriteUsd,
         baselineModel, baselineUsd, cacheSavedUsd, routeSavedUsd, savedUsd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        entry.userId,
        entry.keyId,
        entry.pair,
        entry.role,
        entry.model,
        entry.reason,
        t.inputTokens,
        t.outputTokens,
        t.cacheReadTokens,
        entry.reasoningTokens ?? 0,
        entry.ttftMs ?? null,
        entry.status,
        entry.provider ?? null,
        entry.generationId ?? null,
        t.costUsd,
        entry.latencyMs ?? null,
        entry.finishReason ?? null,
        entry.fallback ?? null,
        new Date().toISOString(),
        t.cacheWriteTokens,
        t.uncachedInputTokens,
        t.inputUsd,
        t.outputUsd,
        t.cacheReadUsd,
        t.cacheWriteUsd,
        t.baselineModel,
        t.baselineUsd,
        t.cacheSavedUsd,
        t.routeSavedUsd,
        t.savedUsd,
      )
      .run();
  } catch (err) {
    console.error("usage_log write failed", err);
  }
  return settlement;
}

/* ---------- Upstream usage parsing (see telemetry.ts) ---------- */
// Passes SSE bytes through untouched, measures TTFT to the first usable text/tool event, and
// records usage when the stream ends or is interrupted.
function scanUsageText(u: UpstreamUsage, buf: { text: string }, text: string, startedAt: number) {
  buf.text += text;
  let i: number;
  while ((i = buf.text.indexOf("\n")) >= 0) {
    const line = buf.text.slice(0, i).trim();
    if (u.ttftMs === null && sseDataHasUsableOutput(line)) u.ttftMs = Date.now() - startedAt;
    absorbSseLine(u, line);
    buf.text = buf.text.slice(i + 1);
  }
}

/**
 * Passes SSE bytes through untouched while extracting usage. Unlike a TransformStream flush-only
 * sniffer, this wrapper finalises exactly once on normal end, upstream error, or client cancel;
 * interrupted streams therefore still settle the tokens (or Orbit estimate) seen so far.
 */
function sniffUsageStream(
  input: ReadableStream<Uint8Array>,
  startedAt: number,
  onDone: (u: UpstreamUsage) => string | void,
  onCancel?: (reason: unknown) => void,
): ReadableStream<Uint8Array> {
  const reader = input.getReader();
  const dec = new TextDecoder();
  const u = emptyUsage();
  const buf = { text: "" };
  let finalised = false;

  const finish = (): string | void => {
    if (finalised) return;
    finalised = true;
    scanUsageText(u, buf, dec.decode(), startedAt);
    if (buf.text) {
      const line = buf.text.trim();
      if (u.ttftMs === null && sseDataHasUsableOutput(line)) u.ttftMs = Date.now() - startedAt;
      absorbSseLine(u, line);
      buf.text = "";
    }
    return onDone(u);
  };

  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      try {
        const { done, value } = await reader.read();
        if (finalised) return;
        if (done) {
          const tail = finish();
          if (tail) ctrl.enqueue(new TextEncoder().encode(tail));
          ctrl.close();
          return;
        }
        if (value && value.byteLength > 0) scanUsageText(u, buf, dec.decode(value, { stream: true }), startedAt);
        ctrl.enqueue(value);
      } catch (err) {
        const cancelled = finalised;
        finish();
        if (!cancelled) ctrl.error(err); // finalised means a client cancel won the race; no downstream remains
      }
    },
    async cancel(reason) {
      finish();
      try { onCancel?.(reason); } catch { /* best-effort upstream abort */ }
      try { await reader.cancel(reason); } catch { /* already closed */ }
    },
  });
}

function chainChunksWithReader(
  chunks: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const buffered = chunks.shift();
      if (buffered) {
        ctrl.enqueue(buffered);
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) ctrl.close();
        else ctrl.enqueue(value);
      } catch (err) {
        ctrl.error(err);
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } catch { /* already closed */ }
    },
  });
}

interface StreamPeek {
  outcome: "usable" | "error" | "timeout" | "eof" | "aborted";
  body: ReadableStream<Uint8Array> | null;
  ms: number;
  /** Bytes scanned before the outcome; used to settle usage from a failed pre-output attempt. */
  bufferedText: string;
}

/**
 * Buffers a streaming Sidekick response only until its first usable text/tool SSE event. Before
 * that point no byte has reached the customer, so an upstream error, EOF or stall can still be
 * replaced by the Lead; after that point the buffered prefix is replayed byte-for-byte.
 */
export async function peekStreamUntilUsable(
  body: ReadableStream<Uint8Array>,
  timeoutMs: number,
  clientSignal?: AbortSignal,
): Promise<StreamPeek> {
  const started = Date.now();
  const reader = body.getReader();
  const dec = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let buf = "";
  let bufferedText = "";
  let timedOut = false;
  let aborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel("sidekick_preoutput_timeout").catch(() => {});
  }, Math.max(1, timeoutMs));
  const onAbort = () => {
    aborted = true;
    reader.cancel("client_aborted").catch(() => {});
  };
  if (clientSignal) {
    if (clientSignal.aborted) onAbort();
    else clientSignal.addEventListener("abort", onAbort, { once: true });
  }

  const cleanup = () => {
    clearTimeout(timer);
    clientSignal?.removeEventListener("abort", onAbort);
  };
  const result = (outcome: StreamPeek["outcome"], stream: ReadableStream<Uint8Array> | null): StreamPeek => {
    cleanup();
    return { outcome, body: stream, ms: Date.now() - started, bufferedText };
  };

  let sawEventError = false;
  let sawError = false;
  const scanLine = (line: string): "usable" | "error" | null => {
    const t = line.trim();
    if (!t) return null;
    if (/^event:\s*error\b/i.test(t)) {
      sawEventError = true;
      return "error";
    }
    if (sseDataIsError(t) || (sawEventError && t.startsWith("data:"))) {
      sawError = true;
      return "error";
    }
    if (sseDataHasUsableOutput(t)) return "usable";
    return null;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      chunks.push(value);
      const decoded = dec.decode(value, { stream: true });
      bufferedText += decoded;
      buf += decoded;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const hit = scanLine(line);
        if (hit === "usable") return result("usable", chainChunksWithReader(chunks, reader));
        if (hit === "error") {
          try { await reader.cancel("sidekick_preoutput_error"); } catch { /* already closed */ }
          return result("error", null);
        }
      }
    }
    const tail = dec.decode();
    bufferedText += tail;
    buf += tail;
    if (buf.trim()) {
      const hit = scanLine(buf);
      if (hit === "usable") return result("usable", chainChunksWithReader(chunks, reader));
      if (hit === "error") sawError = true;
    }
  } catch {
    // Cancellation resolves as done on most runtimes, but a network/abort rejection is the same pre-output failure.
  }
  if (aborted) return result("aborted", null);
  if (timedOut) return result("timeout", null);
  return result(sawError ? "error" : "eof", null);
}


/* ---------- Automatic Prompt Cache Breakpoint Injection ---------- */
function hasCacheControl(obj: unknown): boolean {
  if (!obj || typeof obj !== "object") return false;
  if ("cache_control" in (obj as Record<string, unknown>)) return true;
  if (Array.isArray(obj)) return obj.some(hasCacheControl);
  return false;
}

function markContentEphemeral(content: unknown): unknown {
  if (typeof content === "string") {
    return [{ type: "text", text: content, cache_control: { type: "ephemeral" } }];
  }
  if (Array.isArray(content) && content.length > 0) {
    const copy = content.map((item) => (item && typeof item === "object" ? { ...(item as Record<string, unknown>) } : item));
    const last = copy[copy.length - 1];
    if (last && typeof last === "object" && !("cache_control" in (last as Record<string, unknown>))) {
      (last as Record<string, unknown>).cache_control = { type: "ephemeral" };
    }
    return copy;
  }
  return content;
}

// Automatically injects up to 2 ephemeral prompt-cache breakpoints (system prompt + rolling penultimate turn)
// when the target model supports explicit cache_control and the caller didn't already supply markers.
export function injectPromptCacheControl(
  fwd: Record<string, unknown>,
  model: string,
  isAnthropic: boolean,
): boolean {
  if (!supportsExplicitCacheControl(model)) return false;
  let injected = false;

  // 1. Anthropic top-level `system`
  if (isAnthropic && fwd.system && !hasCacheControl(fwd.system)) {
    const sysLen = typeof fwd.system === "string" ? fwd.system.length : JSON.stringify(fwd.system).length;
    if (sysLen >= 1600) {
      fwd.system = markContentEphemeral(fwd.system);
      injected = true;
    }
  }

  // 2. Messages array: system message (OpenAI) + rolling penultimate message
  if (Array.isArray(fwd.messages) && fwd.messages.length > 0) {
    const alreadyMarked = fwd.messages.some((m) => m && typeof m === "object" && hasCacheControl((m as Record<string, unknown>).content));
    if (!alreadyMarked) {
      const msgs = fwd.messages.map((m) => (m && typeof m === "object" ? { ...(m as Record<string, unknown>) } : m));
      // Mark long system message in OpenAI format
      if (!isAnthropic && msgs[0] && typeof msgs[0] === "object") {
        const m0 = msgs[0] as Record<string, unknown>;
        if (m0.role === "system" && extractText(m0.content).length >= 1600) {
          m0.content = markContentEphemeral(m0.content);
          injected = true;
        }
      }
      // Rolling breakpoint on penultimate message for multi-turn agent loops (3+ turns)
      if (msgs.length >= 3) {
        const pen = msgs[msgs.length - 2] as Record<string, unknown>;
        if (pen && typeof pen === "object" && pen.content && (pen.role === "user" || pen.role === "assistant" || pen.role === "tool")) {
          pen.content = markContentEphemeral(pen.content);
          injected = true;
        }
      }
      if (injected) fwd.messages = msgs;
    }
  }

  return injected;
}

/* ---------- Sidekick guardrails & speed-first forwarding ---------- */
// Applies Sidekick output cap, throughput-first provider preferences, and automatic prompt cache breakpoints.
const CALLER_BILLABLE_ROUTING_KEYS = [
  "models", // OpenRouter fallback model list: can silently upgrade to a paid model
  "route",
  "provider", // provider order/only/ignore/quantization controls price; the gateway re-adds its own policy below
  "plugins", // e.g. OpenRouter's billable web plugin
  "transforms",
  "preset", // OpenRouter presets can carry their own provider/model routing
  "web_search_options", // provider-native search is separately billable on several upstreams
] as const;

export function buildForwardBody(
  body: Record<string, unknown>,
  decision: RouteDecision,
  isOpenAI: boolean,
  platformKey = false,
): { fwd: Record<string, unknown>; cacheInjected: boolean } {
  const fwd: Record<string, unknown> = { ...body, model: decision.model };
  if (platformKey) for (const key of CALLER_BILLABLE_ROUTING_KEYS) delete fwd[key];
  const existingReasoning =
    typeof body.reasoning === "object" && body.reasoning ? (body.reasoning as Record<string, unknown>) : null;
  const pinnedReasoningBudget = Boolean(existingReasoning && "max_tokens" in existingReasoning);

  if (isOpenAI) {
    if (!pinnedReasoningBudget) {
      fwd.reasoning = { ...(existingReasoning || {}), effort: decision.effort };
    }
    if (fwd.usage === undefined) fwd.usage = { include: true };
  } else {
    // Anthropic /v1/messages: forward effort upstream so Claude Code actually receives
    // Sidekick low-effort step-down and x-albireo-effort (respecting pinned token budgets).
    const existingThinking =
      typeof body.thinking === "object" && body.thinking ? (body.thinking as Record<string, unknown>) : null;
    const pinnedThinkingBudget = Boolean(existingThinking && "budget_tokens" in existingThinking);
    if (!pinnedThinkingBudget && !pinnedReasoningBudget) {
      if (decision.model.startsWith("anthropic/")) {
        const existingOC =
          typeof body.output_config === "object" && body.output_config
            ? (body.output_config as Record<string, unknown>)
            : {};
        fwd.output_config = { ...existingOC, effort: decision.effort };
      } else {
        fwd.reasoning = { ...(existingReasoning || {}), effort: decision.effort };
      }
    }
  }
  if (decision.role === "sidekick") {
    const pol = sidekickPolicy(decision.model);
    let capped = false;
    for (const k of ["max_tokens", "max_completion_tokens"]) {
      if (typeof fwd[k] === "number") {
        fwd[k] = Math.min(fwd[k] as number, pol.maxOutputTokens);
        capped = true;
      }
    }
    if (!capped) fwd.max_tokens = pol.maxOutputTokens;
    if (pol.provider && fwd.provider === undefined) fwd.provider = pol.provider;
  } else if (fwd.provider === undefined) {
    // Leads also prefer high-throughput endpoints so interactive coding never hits a slow bargain host.
    fwd.provider = { sort: "throughput", allow_fallbacks: true };
  }
  const cacheInjected = injectPromptCacheControl(fwd, decision.model, !isOpenAI);
  return { fwd, cacheInjected };
}

// Why a Sidekick response should not reach the client, or null when it is usable.
// Auth and credit errors (401, 402) are returned as they are: the Lead would fail the same way.
export function sidekickFailure(status: number, raw: string | null): string | null {
  if (status === 401 || status === 402) return null;
  if (status < 200 || status >= 300) return `upstream_${status}`;
  if (raw === null) return null; // streaming: only the status is known before bytes reach the client
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return "unparseable_response";
  }
  if (j.error) return "upstream_error";
  if (Array.isArray(j.choices)) {
    const c = j.choices[0] as Record<string, unknown> | undefined;
    if (!c) return "no_choices";
    if (c.finish_reason === "length") return "output_limit";
    const m = (c.message || {}) as Record<string, unknown>;
    const hasTools = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (!hasTools && !String(m.content ?? "").trim()) return "empty_output";
    return null;
  }
  if (Array.isArray(j.content)) {
    if (j.stop_reason === "max_tokens") return "output_limit";
    if (j.content.length === 0) return "empty_output";
    return null;
  }
  return "no_choices";
}

interface UpstreamAttempt {
  res: Response | null;
  raw: string | null;
  error: string | null;
  ms: number;
  /** Abort the upstream fetch/socket after response headers too (used when the client disconnects). */
  abort: () => void;
  /** Reconstructed streaming body after the pre-output Sidekick probe buffers its first events. */
  streamBody?: ReadableStream<Uint8Array>;
}

// One upstream call. With a deadline, the timer covers the whole body when not streaming
// and only the response headers when streaming, so a live stream is never cut off.
async function callUpstream(
  url: string,
  headers: Headers,
  fwd: Record<string, unknown>,
  timeoutMs: number | null,
  readBody: boolean,
  clientSignal?: AbortSignal,
): Promise<UpstreamAttempt> {
  const ac = new AbortController();
  const abort = () => ac.abort();
  const timer = timeoutMs ? setTimeout(abort, timeoutMs) : null;
  const onClientAbort = () => abort();
  if (clientSignal) {
    if (clientSignal.aborted) onClientAbort();
    else clientSignal.addEventListener("abort", onClientAbort, { once: true });
  }
  const t0 = Date.now();
  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(fwd), signal: ac.signal });
    const raw = readBody ? await res.text() : null;
    return { res, raw, error: null, ms: Date.now() - t0, abort };
  } catch (err) {
    return {
      res: null,
      raw: null,
      error: clientSignal?.aborted ? "client_aborted" : ac.signal.aborted ? "sidekick_timeout" : "upstream_unreachable",
      ms: Date.now() - t0,
      abort,
    };
  } finally {
    if (timer) clearTimeout(timer);
    clientSignal?.removeEventListener("abort", onClientAbort);
  }
}

/* ---------- Public /v1/models ---------- */
export function handleModels(): Response {
  const created = Math.floor(Date.now() / 1000);
  const data = [
    ...Object.values(PAIRS).map((p) => ({
      id: p.id,
      object: "model",
      created,
      owned_by: "albireo",
      albireo: { group: p.group, label: p.label, lead: p.lead, sidekick: p.sidekick },
    })),
    {
      id: "albireo/sky",
      object: "model",
      created,
      owned_by: "albireo",
      albireo: { group: "custom", label: "Sky (Custom pair)" },
    },
  ];
  return json({ object: "list", data });
}

/* ---------- Orbit VM-key cost estimate ---------- */
// Conservative upper-bound estimate used only as a preflight gate. Actual upstream cost is
// settled from the provider response after the call; cached prompts and shorter outputs cost less.
export function estimateOrbitCostUsd(body: Record<string, unknown>, decision: RouteDecision): number {
  const price = findSkyModel(decision.model);
  const inputUsd = price?.inputUsd ?? 10;
  const outputUsd = price?.outputUsd ?? 40;
  const promptBytes =
    JSON.stringify(body.messages ?? []).length +
    (body.system ? JSON.stringify(body.system).length : 0) +
    (body.tools ? JSON.stringify(body.tools).length : 0);
  // Two bytes/token deliberately overestimates prompt tokens (normal prose is closer to four).
  const promptTokens = Math.ceil(promptBytes / 2);
  const explicitCap = [body.max_tokens, body.max_completion_tokens]
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b)[0];
  const outputTokens = explicitCap ?? (decision.role === "sidekick" ? sidekickPolicy(decision.model).maxOutputTokens : 8192);
  return ((promptTokens * inputUsd + outputTokens * outputUsd) / 1_000_000) * 1.1;
}

/* ---------- Core Proxy Handler for /v1/chat/completions & /v1/messages ---------- */
export async function handleGateway(
  req: Request,
  env: GatewayEnv,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers":
          "authorization, content-type, x-api-key, anthropic-version, anthropic-beta, x-albireo-effort, x-albireo-dial, x-albireo-session, x-albireo-usage-trailer",
        "access-control-expose-headers":
          "x-albireo-pair, x-albireo-role, x-albireo-model, x-albireo-reason, x-albireo-effort, x-albireo-dial, x-albireo-cache-injected, x-albireo-cache-tokens, x-albireo-provider, x-albireo-ttft-ms, x-albireo-fallback, x-albireo-retry, " + TELEMETRY_EXPOSE_HEADERS,
        "access-control-max-age": "86400",
      },
    });
  }

  if (url.pathname === "/v1/models" && req.method === "GET") {
    return handleModels();
  }

  const isAnthropic = url.pathname === "/v1/messages";
  const isOpenAI = url.pathname === "/v1/chat/completions";
  if ((!isAnthropic && !isOpenAI) || req.method !== "POST") {
    return json({ error: { message: "Not found", type: "invalid_request_error" } }, 404);
  }

  // 1. Authenticate Albireo API key + resolve OpenRouter key in 1 query (cached 5s per isolate → <1ms warm).
  const rawKey = extractApiKey(req);
  if (!rawKey || !rawKey.startsWith("alb_")) {
    return json(
      { error: { message: "Missing or invalid Albireo API key (expected alb_…)", type: "authentication_error" } },
      401,
    );
  }
  const keyHash = await sha256Hex(rawKey);
  const nowMs = Date.now();
  let cachedAuth = AUTH_CACHE.get(keyHash);
  if (cachedAuth && cachedAuth.expiresAt <= nowMs) {
    AUTH_CACHE.delete(keyHash);
    cachedAuth = undefined;
  }

  let keyId: string;
  let userId: string;
  let userOpenRouterKey: string | null = null;
  let vmId: string | null = null;
  let userPlan = "free";

  if (cachedAuth) {
    keyId = cachedAuth.keyId;
    userId = cachedAuth.userId;
    userOpenRouterKey = cachedAuth.openRouterKey;
    vmId = cachedAuth.vmId;
    userPlan = cachedAuth.plan;
  } else {
    // user_plan (0006) and orbit_vm (0008) are both LEFT JOINs, so a missing plan row means "free".
    const joined = await env.DB.prepare(
      `SELECT k.id AS keyId, k.userId AS userId, k.vmId AS vmId, liveVm.id AS liveVmId, p.ciphertext AS ciphertext, p.iv AS iv, up.plan AS plan
       FROM api_key k
       LEFT JOIN provider_key p ON p.userId = k.userId AND p.provider = 'openrouter'
       LEFT JOIN orbit_vm liveVm ON liveVm.id = k.vmId AND liveVm.userId = k.userId
       LEFT JOIN user_plan up ON up.userId = k.userId
       WHERE k.hash = ? AND k.revokedAt IS NULL`,
    ).bind(keyHash).first<{ keyId: string; userId: string; vmId: string | null; liveVmId: string | null; ciphertext: string | null; iv: string | null; plan?: string | null }>();
    if (!joined) {
      return json({ error: { message: "Invalid or revoked Albireo API key", type: "authentication_error" } }, 401);
    }
    if (joined.vmId && !joined.liveVmId) {
      return json({ error: { message: "VM-scoped key belongs to a deleted VM", type: "authentication_error" } }, 401);
    }
    keyId = joined.keyId;
    userId = joined.userId;
    vmId = joined.vmId ?? null;
    userPlan = joined.plan || "free";
    let userOrKey: string | null = null;
    if (joined.ciphertext && joined.iv) {
      try {
        userOrKey = await decryptSecret(env, joined.ciphertext, joined.iv, `${userId}:openrouter`);
      } catch {
        return json({ error: { message: "Failed to decrypt saved provider key", type: "server_error" } }, 500);
      }
    }
    lruSet(AUTH_CACHE, keyHash, {
      keyId,
      userId,
      openRouterKey: userOrKey,
      vmId,
      plan: userPlan,
      expiresAt: nowMs + AUTH_CACHE_TTL_MS,
    });
    userOpenRouterKey = userOrKey;
    ctx.waitUntil(
      env.DB.prepare(`UPDATE api_key SET lastUsedAt = ? WHERE id = ?`)
        .bind(new Date().toISOString(), keyId)
        .run(),
    );
  }

  // 3. Parse body & route pair
  let body: Record<string, unknown>;
  try {
    const parsedBody = (await req.json()) as unknown;
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return json({ error: { message: "JSON body must be an object", type: "invalid_request_error" } }, 400);
    }
    body = parsedBody as Record<string, unknown>;
  } catch {
    return json({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }, 400);
  }

  const requestedModel = typeof body.model === "string" ? body.model : "albireo/free";
  const pair = await resolvePairForUser(env, userId, requestedModel);
  if (!pair) {
    return json(
      { error: { message: `Unknown Albireo model: ${requestedModel}. Call GET /v1/models to list valid pairs.`, type: "invalid_request_error" } },
      400,
    );
  }

  // Platform-key billing gate (P0): never allow unmetered platform OpenRouter spend on paid pairs.
  // Free pairs (albireo/free*) may use the platform key; paid pairs require the user's BYOK key
  // (or the Postgres credit ledger on the Go gateway).
  const isFreePair = pair.id === "albireo/free" || pair.id.startsWith("albireo/free-");
  const isVmScoped = vmId !== null;
  const allowPlatform = isFreePair || PAID_PLANS.has(userPlan) || env.ALLOW_PLATFORM_KEY_PAID === "1" || isVmScoped;
  // VM-scoped keys are managed Orbit credentials: they use the platform upstream key so their
  // spend can be metered into mira / allowance / credits instead of a user's BYOK OpenRouter key.
  const usesPlatformKey = isVmScoped || !userOpenRouterKey;
  const openRouterKey = isVmScoped
    ? env.OPENROUTER_API_KEY ?? null
    : userOpenRouterKey ?? (allowPlatform ? env.OPENROUTER_API_KEY ?? null : null);
  if (!openRouterKey) {
    if (isVmScoped) {
      return json({ error: { message: "Orbit gateway upstream is not configured", type: "server_error" } }, 500);
    }
    if (!userOpenRouterKey && !allowPlatform) {
      return json(
        {
          error: {
            message:
              `Paid pair ${pair.id} requires your own OpenRouter API key saved at /account. Free pairs (albireo/free) work without a key.`,
            type: "insufficient_credits",
          },
        },
        402,
      );
    }
    return json(
      {
        error: {
          message: "No OpenRouter key saved on your Albireo account. Add one at /account to call models.",
          type: "invalid_request_error",
        },
      },
      400,
    );
  }

  const hdrEffort = req.headers.get("x-albireo-effort")?.toLowerCase();
  const explicitEffort = EFFORTS.has(hdrEffort || "");
  const bodyEffort =
    body.reasoning && typeof body.reasoning === "object"
      ? String((body.reasoning as Record<string, unknown>).effort || "").toLowerCase()
      : body.output_config && typeof body.output_config === "object"
        ? String((body.output_config as Record<string, unknown>).effort || "").toLowerCase()
        : "";
  const requestedEffort = (explicitEffort
    ? hdrEffort
    : EFFORTS.has(bodyEffort)
      ? bodyEffort
      : pair.defaultEffort) as "low" | "medium" | "high";

  // x-albireo-dial overrides the pair's saved dial for this request (eco, balanced or max).
  const hdrDial = req.headers.get("x-albireo-dial")?.toLowerCase();
  const dial = hdrDial === "eco" || hdrDial === "balanced" || hdrDial === "max" ? hdrDial : pair.dial;
  const msgsArr = Array.isArray(body.messages) ? body.messages : [];

  // 3b. Session-sticky Cache-Catchup Guard & Lead Diagnosis Ownership: honor explicit client
  // session IDs (metadata.user_id, prompt_cache_key, user) and strip <system-reminder> boilerplate.
  const metaUserId =
    body.metadata && typeof body.metadata === "object" && typeof (body.metadata as Record<string, unknown>).user_id === "string"
      ? String((body.metadata as Record<string, unknown>).user_id)
      : "";
  const clientSessHint =
    req.headers.get("x-albireo-session") ||
    metaUserId ||
    (typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "") ||
    (typeof body.user === "string" ? body.user : "");
  const firstUser = msgsArr.find((m) => m && typeof m === "object" && (m as Record<string, unknown>).role === "user") as
    | Record<string, unknown>
    | undefined;
  const sessSeed = clientSessHint
    ? `${userId}:${pair.id}:${clientSessHint}`
    : `${userId}:${pair.id}:${extractText(body.system)}:${stripSystemReminders(extractText(firstUser?.content)).slice(0, 240)}`;
  const sessionKey = await sha256Hex(sessSeed);
  const prevSess = SESSION_CACHE.get(sessionKey);
  const initial = decideRoute(msgsArr, pair, requestedEffort, dial, prevSess);
  const approxPromptTokens = Math.round(
    (JSON.stringify(msgsArr).length +
      (body.system ? JSON.stringify(body.system).length : 0) +
      (body.tools ? JSON.stringify(body.tools).length : 0)) /
      4,
  );

  let decision = initial;
  if (
    prevSess &&
    prevSess.warmUntil > nowMs &&
    prevSess.role === "lead" &&
    prevSess.model === pair.lead &&
    decision.role === "sidekick" &&
    decision.reason === "boundary_sidekick" &&
    approxPromptTokens >= 12_000
  ) {
    // Switching from a >=12K warm Lead cache to a cold Sidekick pays full uncached prefill; stay warm.
    decision = { ...decision, role: "lead", model: pair.lead, reason: "cache_guard_hold" };
  }

  // 3c. Role-aware reasoning effort step-down for fast Sidekicks (without truncating output!).
  if (decision.role === "sidekick" && !explicitEffort) {
    const pol = sidekickPolicy(decision.model);
    if (decision.reason === "tool_continuation") {
      // Routine tool-result continuations never need heavy medium/high reasoning.
      decision = { ...decision, effort: "low" };
    } else if (pol.defaultEffort && dial !== "max") {
      decision = { ...decision, effort: pol.defaultEffort };
    }
  }

  // 4. Forward upstream to OpenRouter (native Anthropic /v1/messages OR OpenAI /v1/chat/completions)
  const upstreamUrl = isAnthropic
    ? "https://openrouter.ai/api/v1/messages"
    : "https://openrouter.ai/api/v1/chat/completions";

  const upstreamHeaders = new Headers({
    "content-type": "application/json",
    "authorization": `Bearer ${openRouterKey}`,
    "http-referer": env.BETTER_AUTH_URL,
    "x-title": "Albireo Fusion",
  });
  if (isAnthropic) {
    upstreamHeaders.set("x-api-key", openRouterKey);
    const av = req.headers.get("anthropic-version");
    const ab = req.headers.get("anthropic-beta");
    upstreamHeaders.set("anthropic-version", av || "2023-06-01");
    if (ab) upstreamHeaders.set("anthropic-beta", ab);
  }

  const wantStream = body.stream === true;
  // A client cap below the Sidekick's minimum would only truncate it and pay twice; use the Lead.
  if (decision.role === "sidekick") {
    const min = sidekickPolicy(decision.model).minOutputTokens;
    const cap = [body.max_tokens, body.max_completion_tokens].find((v) => typeof v === "number") as number | undefined;
    if (min && cap !== undefined && cap < min) {
      decision = { ...decision, role: "lead", model: pair.lead, reason: "sidekick_budget", effort: requestedEffort };
    }
  }
  const orbitHigher = isVmScoped && !isMiraPair(pair);
  const orbitEstimateUsd = orbitHigher ? estimateOrbitCostUsd(body, decision) : 0;
  const baseLog = { userId, keyId, pairLead: pair.lead, orbitVmId: vmId, orbitHigher, orbitEstimateUsd };
  if (isVmScoped) {
    if (isMiraPair(pair)) {
      ctx.waitUntil(
        incrementOrbitMira(env.DB, userId).catch((err) => console.error("orbit mira counter failed", err)),
      );
    } else {
      const estimate = orbitEstimateUsd;
      const spendable = await orbitSpendableBalance(env.DB, userId);
      if (spendable + 1e-9 < estimate) {
        return json(
          {
            error: {
              message: "allowance exhausted",
              type: "insufficient_credits",
            },
          },
          402,
        );
      }
    }
  }

  let fallback: string | null = null;
  const reqStart = Date.now();
  let built = buildForwardBody(body, decision, isOpenAI, usesPlatformKey);
  const sidekickDeadline =
    decision.role === "sidekick"
      ? wantStream
        ? sidekickPolicy(decision.model).streamHeaderTimeoutMs
        : sidekickPolicy(decision.model).timeoutMs
      : null;

  let attempt = await callUpstream(upstreamUrl, upstreamHeaders, built.fwd, sidekickDeadline, !wantStream, req.signal);

  // 5. Sidekick fallback: anything unusable from the Sidekick goes to the Lead in the same request,
  // before a single byte reaches the client. For streams, "unusable" includes an error, EOF or
  // stall before the first usable text/tool event — not just a bad HTTP status.
  if (decision.role === "sidekick") {
    let preOutputFailure: string | null = null;
    let preOutputPeek: StreamPeek | null = null;
    if (
      wantStream &&
      attempt.res?.ok &&
      attempt.res.body &&
      (attempt.res.headers.get("content-type") || "").includes("text/event-stream")
    ) {
      const remainingMs = sidekickDeadline ? Math.max(1, sidekickDeadline - attempt.ms) : sidekickPolicy(decision.model).streamHeaderTimeoutMs;
      const peek = await peekStreamUntilUsable(attempt.res.body, remainingMs, req.signal);
      preOutputPeek = peek;
      if (peek.outcome === "usable" && peek.body) {
        attempt.streamBody = peek.body;
      } else {
        preOutputFailure = peek.outcome === "aborted" ? "client_aborted" : `sidekick_preoutput_${peek.outcome}`;
      }
    }
    if (attempt.error === "client_aborted" || preOutputFailure === "client_aborted") {
      attempt.abort();
      return json({ error: { message: "Client disconnected", type: "client_closed_request" } }, 499);
    }
    const why = preOutputFailure ?? (attempt.res ? sidekickFailure(attempt.res.status, wantStream ? null : attempt.raw) : attempt.error);
    if (why) {
      const failed = preOutputFailure && preOutputPeek ? usageFromSse(preOutputPeek.bufferedText) : usageFromRaw(attempt.raw);
      ctx.waitUntil(
        logUsage(env, {
          ...baseLog, pair: decision.pairId, role: decision.role, model: decision.model, reason: decision.reason,
          promptTokens: failed.promptTokens, completionTokens: failed.completionTokens,
          cachedTokens: failed.cachedTokens, cacheWriteTokens: failed.cacheWriteTokens, reasoningTokens: failed.reasoningTokens, ttftMs: attempt.ms,
          status: attempt.res?.status ?? 504, provider: failed.provider, generationId: failed.generationId,
          costUsd: failed.costUsd, latencyMs: attempt.ms, finishReason: failed.finishReason, fallback: `attempt:${why}`,
        }),
      );
      if (attempt.res && wantStream) {
        attempt.abort();
        try { await attempt.res.body?.cancel(); } catch { /* already closed or locked by the probe */ }
      }
      fallback = why;
      decision = { ...decision, role: "lead", model: pair.lead, reason: "sidekick_fallback", effort: requestedEffort };
      built = buildForwardBody(body, decision, isOpenAI, usesPlatformKey);
      attempt = await callUpstream(upstreamUrl, upstreamHeaders, built.fwd, null, !wantStream, req.signal);
    }
  }

  // 6. A Lead reply with no text and no tool calls (seen on 2 of 5 escalations on 8 Dec: reasoning only,
  // end_turn) is retried once on the Lead. Streams are already reaching the client, so they pass as sent.
  let retried: string | null = null;
  if (decision.role === "lead" && !wantStream && attempt.res?.ok && sidekickFailure(200, attempt.raw) === "empty_output") {
    const empty = usageFromRaw(attempt.raw);
    ctx.waitUntil(
      logUsage(env, {
        ...baseLog, pair: decision.pairId, role: decision.role, model: decision.model, reason: decision.reason,
        promptTokens: empty.promptTokens, completionTokens: empty.completionTokens,
        cachedTokens: empty.cachedTokens, cacheWriteTokens: empty.cacheWriteTokens, reasoningTokens: empty.reasoningTokens, ttftMs: attempt.ms,
        status: attempt.res.status, provider: empty.provider, generationId: empty.generationId,
        costUsd: empty.costUsd, latencyMs: attempt.ms, finishReason: empty.finishReason, fallback: "attempt:lead_empty_output",
      }),
    );
    retried = "lead_empty_output";
    built = buildForwardBody(body, decision, isOpenAI, usesPlatformKey);
    attempt = await callUpstream(upstreamUrl, upstreamHeaders, built.fwd, null, true, req.signal);
  }

  if (!attempt.res) {
    return json({ error: { message: "Upstream provider unreachable", type: "api_error" } }, 502);
  }
  const upstreamRes = attempt.res;

  // Record warm session cache affinity and Lead diagnosis ownership on successful responses (5-min TTL).
  if (upstreamRes.ok) {
    let nextLeadDiag = 0;
    if (
      decision.reason === "stumble_escalation" ||
      decision.reason === "spin_escalation" ||
      decision.reason === "stall_escalation"
    ) {
      nextLeadDiag = leadDiagnosisBudget(dial);
    } else if (decision.reason === "lead_diagnosis") {
      nextLeadDiag = Math.max(0, (prevSess?.leadDiagnosisRemaining ?? 1) - 1);
    }
    lruSet(SESSION_CACHE, sessionKey, {
      role: decision.role,
      model: decision.model,
      approxTokens: approxPromptTokens,
      warmUntil: Date.now() + SESSION_CACHE_TTL_MS,
      leadDiagnosisRemaining: nextLeadDiag,
    });
  }

  const outHeaders = new Headers(upstreamRes.headers);
  outHeaders.delete("content-length");
  outHeaders.delete("content-encoding");
  outHeaders.set("access-control-allow-origin", "*");
  outHeaders.set(
    "access-control-expose-headers",
    "x-albireo-pair, x-albireo-role, x-albireo-model, x-albireo-reason, x-albireo-effort, x-albireo-dial, x-albireo-cache-injected, x-albireo-cache-tokens, x-albireo-provider, x-albireo-ttft-ms, x-albireo-fallback, x-albireo-retry, " +
      TELEMETRY_EXPOSE_HEADERS,
  );
  outHeaders.set("x-albireo-route", routeHeader(decision.role, decision.model));
  outHeaders.set("x-albireo-pair", decision.pairId);
  outHeaders.set("x-albireo-role", decision.role);
  outHeaders.set("x-albireo-model", decision.model);
  outHeaders.set("x-albireo-reason", decision.reason);
  outHeaders.set("x-albireo-effort", decision.effort);
  outHeaders.set("x-albireo-dial", dial);
  outHeaders.set("x-albireo-cache-injected", built.cacheInjected ? "1" : "0");
  if (fallback) outHeaders.set("x-albireo-fallback", fallback);
  if (retried) outHeaders.set("x-albireo-retry", retried);

  const finalEntry = (u: UpstreamUsage): UsageEntry => ({
    ...baseLog, pair: decision.pairId, role: decision.role, model: decision.model, reason: decision.reason,
    promptTokens: u.promptTokens, completionTokens: u.completionTokens,
    cachedTokens: u.cachedTokens, cacheWriteTokens: u.cacheWriteTokens, reasoningTokens: u.reasoningTokens,
    ttftMs: u.ttftMs ?? (wantStream ? null : Date.now() - reqStart),
    status: upstreamRes.status, provider: u.provider, generationId: u.generationId,
    costUsd: u.costUsd, latencyMs: Date.now() - reqStart, finishReason: u.finishReason, fallback,
  });

  const isStream = wantStream || (upstreamRes.headers.get("content-type") || "").includes("text/event-stream");
  if (isStream && upstreamRes.ok && upstreamRes.body) {
    // Usage & TTFT are read from the stream as it passes through, and logged exactly once when it
    // ends, errors or is cancelled. Headers are already sent by then, so the telemetry numbers
    // follow the last event as one SSE comment line on a clean end.
    const trailer = req.headers.get("x-albireo-usage-trailer") !== "0";
    const finalAttempt = attempt;
    const sniffed = sniffUsageStream(
      finalAttempt.streamBody ?? upstreamRes.body,
      reqStart,
      (u) => {
        const entry = finalEntry(u);
        const t = telemetryFor(env, entry);
        ctx.waitUntil(logUsage(env, { ...entry, telemetry: t }));
        return trailer ? telemetrySseComment(decision.role, decision.model, t) : undefined;
      },
      () => finalAttempt.abort(),
    );
    return new Response(sniffed, { status: upstreamRes.status, headers: outHeaders });
  }

  const rawText = attempt.raw ?? (await upstreamRes.text());
  const parsed = usageFromRaw(rawText);
  if (parsed.cachedTokens > 0) outHeaders.set("x-albireo-cache-tokens", String(parsed.cachedTokens));
  if (parsed.provider) outHeaders.set("x-albireo-provider", parsed.provider);
  outHeaders.set("x-albireo-ttft-ms", String(Date.now() - reqStart));
  const entry = finalEntry(parsed);
  const t = telemetryFor(env, entry);
  for (const [k, v] of Object.entries(telemetryHeaders(t))) outHeaders.set(k, v);
  const write = logUsage(env, { ...entry, telemetry: t });
  if (entry.orbitHigher) {
    // The upstream cost is known before the non-streaming response is sent, so an atomic settlement
    // that could not be covered is still rejectable here. Streaming cannot use this door after bytes
    // reach the client; it is covered by the preflight estimate and reported at settlement.
    const settled = await write;
    if (settled && !settled.covered) {
      return json(
        { error: { message: "allowance exhausted", type: "insufficient_credits" } },
        402,
      );
    }
  } else {
    ctx.waitUntil(write);
  }
  return new Response(rawText, { status: upstreamRes.status, headers: outHeaders });
}

/* ---------- Signed-In Account Live Test Helper ---------- */
export async function runAccountTest(
  env: GatewayEnv,
  ctx: ExecutionContext,
  userId: string,
  pairId: string,
): Promise<Response> {
  const pkRow = await env.DB.prepare(
    `SELECT ciphertext, iv FROM provider_key WHERE userId = ? AND provider = 'openrouter'`,
  ).bind(userId).first<{ ciphertext: string; iv: string }>();
  const planRow = await env.DB.prepare(
    `SELECT plan FROM user_plan WHERE userId = ?`,
  ).bind(userId).first<{ plan: string }>();

  const pair = await resolvePairForUser(env, userId, pairId || "albireo/free");
  if (!pair) return json({ error: "bad_pair", message: "Unknown pair." }, 400);

  const isFreePair = pair.id === "albireo/free" || pair.id.startsWith("albireo/free-");
  const hasPaidPlan = PAID_PLANS.has(planRow?.plan || "free");
  const openRouterKey = pkRow
    ? await decryptSecret(env, pkRow.ciphertext, pkRow.iv, `${userId}:openrouter`)
    : isFreePair || hasPaidPlan || env.ALLOW_PLATFORM_KEY_PAID === "1"
      ? env.OPENROUTER_API_KEY || ""
      : "";
  if (!openRouterKey) {
    return json(
      {
        error: isFreePair ? "no_openrouter_key" : "byok_required",
        message: isFreePair
          ? "Save your OpenRouter key first."
          : `Testing paid pair ${pair.id} requires your own OpenRouter API key saved at /account.`,
      },
      isFreePair ? 400 : 402,
    );
  }
  const testMessages = [{ role: "user", content: "Reply with exactly: Albireo online." }];
  const decision = decideRoute(testMessages, pair, pair.defaultEffort);

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${openRouterKey}`,
      "http-referer": env.BETTER_AUTH_URL,
      "x-title": "Albireo Fusion Test",
    },
    body: JSON.stringify({
      model: decision.model,
      messages: testMessages,
      max_tokens: 40,
      reasoning: { effort: decision.effort },
    }),
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const u = (data.usage as Record<string, unknown> | undefined) || {};
  ctx.waitUntil(
    logUsage(env, {
      userId,
      keyId: null,
      pair: decision.pairId,
      role: decision.role,
      model: decision.model,
      reason: decision.reason,
      promptTokens: Number(u.prompt_tokens ?? 0) || 0,
      completionTokens: Number(u.completion_tokens ?? 0) || 0,
      costUsd: u.cost != null && Number.isFinite(Number(u.cost)) ? Number(u.cost) : null,
      pairLead: pair.lead,
      status: res.status,
    }),
  );

  if (!res.ok) {
    const errMsg =
      (data.error && typeof data.error === "object" && (data.error as Record<string, unknown>).message) ||
      `OpenRouter returned ${res.status}`;
    return json({ ok: false, status: res.status, error: String(errMsg), routed: decision }, res.status);
  }

  const choices = Array.isArray(data.choices) ? (data.choices as Record<string, unknown>[]) : [];
  const msg = choices[0]?.message as Record<string, unknown> | undefined;
  return json({
    ok: true,
    reply: String(msg?.content || "").trim(),
    routed: decision,
  });
}
