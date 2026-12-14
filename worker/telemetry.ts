// Gateway usage telemetry: normalises upstream usage blocks, prices each call, and compares it with
// running the same tokens on a single reference ("baseline") model. Pure functions only, so they can
// be unit-tested without a Worker runtime. Query helpers for the usage APIs live in usage-api.ts.
import { PAIRS, SKY_CATALOG } from "./catalog";

/* ====================================================================================
 * 1. Usage parsing (Anthropic /v1/messages, OpenAI-style /v1/chat/completions, OpenRouter)
 * ==================================================================================== */

export interface UpstreamUsage {
  /** Total input tokens, including cache reads and cache writes (normalised across wire formats). */
  promptTokens: number;
  completionTokens: number;
  /** Input tokens served from the provider's prompt cache (OpenRouter `cached_tokens`, Anthropic `cache_read_input_tokens`). */
  cachedTokens: number;
  /** Input tokens written to the prompt cache (OpenRouter `cache_write_tokens`, Anthropic `cache_creation_input_tokens`). */
  cacheWriteTokens: number;
  reasoningTokens: number;
  ttftMs: number | null;
  /** Billed cost reported upstream (OpenRouter `usage.cost`, plus `upstream_inference_cost` for provider BYOK). */
  costUsd: number | null;
  provider: string | null;
  generationId: string | null;
  finishReason: string | null;
  /** Raw Anthropic-shape `input_tokens` (excludes cache reads and writes); null for OpenAI-shape usage. */
  anthropicInput: number | null;
}

export const emptyUsage = (): UpstreamUsage => ({
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  ttftMs: null,
  costUsd: null,
  provider: null,
  generationId: null,
  finishReason: null,
  anthropicInput: null,
});

const num = (v: unknown): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// Anthropic: `input_tokens` covers only the tokens after the last cache breakpoint, so
// total input = input_tokens + cache_read_input_tokens + cache_creation_input_tokens
// (https://platform.claude.com/docs/en/build-with-claude/prompt-caching, FAQ).
// OpenAI / OpenRouter chat: `prompt_tokens` already includes `prompt_tokens_details.cached_tokens` and
// `cache_write_tokens` (https://openrouter.ai/docs/use-cases/usage-accounting).
function absorbUsageBlock(u: UpstreamUsage, usage: Record<string, unknown>) {
  const pDet = (usage.prompt_tokens_details || usage.input_tokens_details) as Record<string, unknown> | undefined;
  const cDet = (usage.completion_tokens_details || usage.output_tokens_details) as Record<string, unknown> | undefined;
  const isAnthropicShape =
    usage.prompt_tokens === undefined &&
    (usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined || !pDet) &&
    usage.input_tokens !== undefined;

  const cr = num(pDet?.cached_tokens ?? usage.cache_read_input_tokens);
  const cw = num(pDet?.cache_write_tokens ?? usage.cache_creation_input_tokens);
  if (cr !== null && cr > 0) u.cachedTokens = cr;
  if (cw !== null && cw > 0) u.cacheWriteTokens = cw;

  if (isAnthropicShape) {
    const i = num(usage.input_tokens);
    if (i !== null && (i > 0 || u.anthropicInput === null)) u.anthropicInput = i;
  } else {
    const p = num(usage.prompt_tokens ?? usage.input_tokens);
    if (p !== null && p > 0) u.promptTokens = p;
  }
  const c = num(usage.completion_tokens ?? usage.output_tokens);
  if (c !== null && c > 0) u.completionTokens = c;
  const reas = num(cDet?.reasoning_tokens);
  if (reas !== null && reas > 0) u.reasoningTokens = reas;

  const cost = num(usage.cost);
  if (cost !== null) {
    const cd = usage.cost_details as Record<string, unknown> | undefined;
    // With provider BYOK on OpenRouter, `cost` is only OpenRouter's fee; the provider bills the rest.
    const upstream = usage.is_byok === true ? num(cd?.upstream_inference_cost) : null;
    u.costUsd = cost + (upstream ?? 0);
  }
  if (u.anthropicInput !== null) u.promptTokens = u.anthropicInput + u.cachedTokens + u.cacheWriteTokens;
}

/** Reads one JSON object from either wire format (a full response, or one SSE event) into `u`. */
export function absorbUsage(u: UpstreamUsage, j: Record<string, unknown>) {
  if (typeof j.provider === "string") u.provider = j.provider;
  if (typeof j.id === "string" && !u.generationId) u.generationId = j.id;
  const msg = j.message as Record<string, unknown> | undefined; // Anthropic message_start
  if (msg && typeof msg === "object") {
    if (typeof msg.id === "string") u.generationId = msg.id;
    const mu = msg.usage as Record<string, unknown> | undefined;
    if (mu && typeof mu === "object") absorbUsageBlock(u, mu);
  }
  const usage = j.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage === "object") absorbUsageBlock(u, usage);
  const choices = j.choices as Record<string, unknown>[] | undefined;
  const fr = Array.isArray(choices) && choices[0] ? choices[0].finish_reason : undefined;
  if (typeof fr === "string") u.finishReason = fr;
  if (typeof j.stop_reason === "string") u.finishReason = j.stop_reason;
  const delta = j.delta as Record<string, unknown> | undefined;
  if (delta && typeof delta.stop_reason === "string") u.finishReason = delta.stop_reason;
}

export function usageFromRaw(raw: string | null): UpstreamUsage {
  const u = emptyUsage();
  if (!raw) return u;
  try {
    absorbUsage(u, JSON.parse(raw) as Record<string, unknown>);
  } catch { /* non-JSON upstream */ }
  return u;
}

/** Parses a whole SSE body (used by tests and by the stream sniffer line by line). */
export function absorbSseLine(u: UpstreamUsage, line: string) {
  if (!line.startsWith("data:")) return;
  const data = line.slice(5).trim();
  if (!data || data === "[DONE]") return;
  if (!/"usage"|"finish_reason":"|"stop_reason":"|"message_start"|"provider"/.test(data)) return;
  try {
    absorbUsage(u, JSON.parse(data) as Record<string, unknown>);
  } catch { /* partial or non-JSON event */ }
}


/**
 * True when one SSE `data:` line carries the first user-usable output: non-empty text or
 * tool-call content in either the OpenAI or Anthropic wire format. Role-only chunks, keep-alive
 * comments, usage-only chunks and reasoning deltas deliberately do not count.
 */
export function sseDataHasUsableOutput(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return false;
  const data = trimmed.slice(5).trim();
  if (!data || data === "[DONE]") return false;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return false;
  }

  const usefulText = (v: unknown): boolean => {
    if (typeof v === "string") return v.length > 0;
    if (Array.isArray(v)) {
      return v.some((part) => {
        if (!part || typeof part !== "object") return false;
        const p = part as Record<string, unknown>;
        return (typeof p.text === "string" && p.text.length > 0) || p.type === "tool_use" || p.type === "server_tool_use";
      });
    }
    return false;
  };
  const usefulTools = (v: unknown): boolean => {
    if (!Array.isArray(v)) return false;
    return v.some((tc) => {
      if (!tc || typeof tc !== "object") return false;
      const t = tc as Record<string, unknown>;
      const fn = t.function as Record<string, unknown> | undefined;
      return Boolean(
        (typeof t.name === "string" && t.name) ||
          (fn && ((typeof fn.name === "string" && fn.name) || (typeof fn.arguments === "string" && fn.arguments))),
      );
    });
  };

  // OpenAI chat completions chunks.
  const choices = Array.isArray(j.choices) ? (j.choices as Record<string, unknown>[]) : [];
  for (const choice of choices) {
    const delta = (choice?.delta || choice?.message) as Record<string, unknown> | undefined;
    if (!delta || typeof delta !== "object") continue;
    if (usefulText(delta.content) || usefulTools(delta.tool_calls)) return true;
  }

  // Anthropic messages stream events.
  if (j.type === "content_block_start") {
    const block = j.content_block as Record<string, unknown> | undefined;
    if (block && (block.type === "tool_use" || block.type === "server_tool_use" || usefulText(block.text))) return true;
  }
  if (j.type === "content_block_delta") {
    const delta = j.delta as Record<string, unknown> | undefined;
    if (!delta) return false;
    if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) return true;
    if (delta.type === "input_json_delta" && typeof delta.partial_json === "string" && delta.partial_json.length > 0) return true;
  }
  return false;
}

/** True when an SSE line represents an upstream error object rather than model output. */
export function sseDataIsError(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return false;
  const data = trimmed.slice(5).trim();
  if (!data || data === "[DONE]") return false;
  try {
    const j = JSON.parse(data) as Record<string, unknown>;
    return Boolean(j && typeof j === "object" && j.error);
  } catch {
    return false;
  }
}

export function usageFromSse(body: string): UpstreamUsage {
  const u = emptyUsage();
  for (const line of body.split("\n")) absorbSseLine(u, line.trim());
  return u;
}

/* ====================================================================================
 * 2. Prices
 * ==================================================================================== */

export interface ModelPrice {
  inputUsd: number; // per 1M input tokens, list price
  outputUsd: number; // per 1M output tokens (reasoning tokens bill as output)
  cacheReadX: number; // multiplier on inputUsd for cache reads
  cacheWriteX: number; // multiplier on inputUsd for cache writes
}

/*
 * Cache multipliers relative to the model's base input price, checked 2026-12-09:
 * - Anthropic: reads 0.1x; Opus 5.5 and Sonnet 5.5 reads 0.05x; Fable 5.x reads 0.025x. 5-minute
 *   cache writes 1.25x (1-hour writes are 2x; the gateway only injects 5-minute `ephemeral` breakpoints).
 *   https://platform.claude.com/docs/en/build-with-claude/prompt-caching (Pricing + table footnotes)
 * - OpenAI: GPT-6.1 / GPT-6.2 cached input 0.05x; GPT-6 and GPT-5.x 0.1x; GPT-4.1 / o3 0.25x;
 *   GPT-4o 0.5x. Writes 1.25x for GPT-5.6 and later (30-minute TTL), free before that.
 *   https://developers.openai.com/api/docs/pricing , https://openrouter.ai/docs/features/prompt-caching
 * - Google Gemini: reads 0.25x; implicit writes free, explicit writes = input price plus 5 minutes of
 *   storage (not a clean multiplier; modelled as 1.0x, i.e. storage is ignored).
 * - DeepSeek reads 0.1x, writes 1x. xAI / Moonshot reads 0.25x, writes 1x. Alibaba Qwen (explicit) reads
 *   0.1x, writes 1.25x. Z.ai reads ~0.2x, writes 1x.  https://openrouter.ai/docs/features/prompt-caching
 * - Anything else: 1.0x / 1.0x, i.e. we never claim a cache saving we can't source.
 */
export function cacheMultipliers(model: string): { read: number; write: number } {
  const m = model.toLowerCase();
  if (m.startsWith("anthropic/")) {
    if (/fable-5|mythos-5/.test(m)) return { read: 0.025, write: 1.25 };
    if (/opus-5\.5|sonnet-5\.5/.test(m)) return { read: 0.05, write: 1.25 };
    return { read: 0.1, write: 1.25 };
  }
  if (m.startsWith("openai/")) {
    if (/gpt-6\.[12]/.test(m)) return { read: 0.05, write: 1.25 };
    if (/gpt-6|gpt-5\.(6|[7-9])/.test(m)) return { read: 0.1, write: 1.25 };
    if (/gpt-5/.test(m)) return { read: 0.1, write: 1 };
    if (/gpt-4\.1|\/o[34]/.test(m)) return { read: 0.25, write: 1 };
    return { read: 0.5, write: 1 };
  }
  if (m.startsWith("google/")) return { read: 0.25, write: 1 };
  if (m.startsWith("deepseek/")) return { read: 0.1, write: 1 };
  if (m.startsWith("x-ai/") || m.startsWith("moonshotai/")) return { read: 0.25, write: 1 };
  if (m.startsWith("qwen/")) return { read: 0.1, write: 1.25 };
  if (m.startsWith("z-ai/")) return { read: 0.2, write: 1 };
  return { read: 1, write: 1 };
}

// List prices for pair models that are not in the Sky catalog. Kept empty on purpose until each
// is sourced: an unpriced model reports cost from OpenRouter's `usage.cost` and no baseline.
export const EXTRA_PRICES: Record<string, { inputUsd: number; outputUsd: number }> = {};

const PRICE_BY_ID = new Map<string, { inputUsd: number; outputUsd: number }>();
for (const m of SKY_CATALOG) PRICE_BY_ID.set(m.id.toLowerCase(), { inputUsd: m.inputUsd, outputUsd: m.outputUsd });

export function modelPrice(model: string | null | undefined): ModelPrice | null {
  if (!model) return null;
  const id = model.trim().toLowerCase();
  const base =
    PRICE_BY_ID.get(id) ||
    EXTRA_PRICES[id] ||
    (id.endsWith(":free") ? { inputUsd: 0, outputUsd: 0 } : undefined);
  if (!base) return null;
  const x = cacheMultipliers(id);
  return { ...base, cacheReadX: x.read, cacheWriteX: x.write };
}

/** Display name for a model id ("anthropic/claude-sonnet-5.5" -> "Sonnet 5.5"). */
export function modelLabel(model: string | null | undefined): string {
  if (!model) return "";
  const hit = SKY_CATALOG.find((m) => m.id.toLowerCase() === model.toLowerCase());
  if (hit) return hit.name;
  return model.split("/").pop() || model;
}

/* ====================================================================================
 * 3. Baselines
 * ==================================================================================== */

// The single model each pair is compared against. Default: the pair's Lead at list price, no cache
// discount. Override per pair here, or at deploy time with TELEMETRY_BASELINES (JSON object
// `{"albireo/vega": "anthropic/claude-sonnet-5.5", "sky/*": "anthropic/claude-sonnet-5.5"}`).
export const BASELINE_OVERRIDES: Record<string, string> = {};

export function parseBaselineEnv(raw: string | undefined | null): Record<string, string> {
  if (!raw) return {};
  try {
    const j = JSON.parse(raw) as unknown;
    if (!j || typeof j !== "object" || Array.isArray(j)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
      if (typeof v === "string" && v.includes("/")) out[k.toLowerCase()] = v;
    }
    return out;
  } catch {
    return {};
  }
}

const normPair = (pairId: string) => {
  const p = pairId.trim().toLowerCase();
  return p.includes("/") ? p : `albireo/${p}`;
};

export function leadForPair(pairId: string): string | null {
  const p = normPair(pairId);
  const key = p.startsWith("albireo/") ? p.slice("albireo/".length) : p;
  return PAIRS[key]?.lead ?? null;
}

export function baselineModelFor(
  pairId: string,
  pairLead: string | null | undefined,
  overrides: Record<string, string> = {},
): string | null {
  const p = normPair(pairId);
  const o = { ...BASELINE_OVERRIDES, ...overrides };
  if (o[p]) return o[p];
  if (p.startsWith("sky/") && o["sky/*"]) return o["sky/*"];
  return pairLead || leadForPair(p);
}

/* ====================================================================================
 * 4. Per-call telemetry
 * ==================================================================================== */

export interface CallTelemetry {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  reasoningTokens: number;
  /** Price components at list price with cache multipliers; null when the model is unpriced. */
  inputUsd: number | null;
  outputUsd: number | null;
  cacheReadUsd: number | null;
  cacheWriteUsd: number | null;
  /** What was paid: upstream-reported cost when present, otherwise the priced sum above. */
  costUsd: number | null;
  baselineModel: string | null;
  /** Same tokens on the baseline model, list price, no cache discount. */
  baselineUsd: number | null;
  /** Cache effect on the routed model: no-cache list cost minus priced cost. Negative when writes outweigh reads. */
  cacheSavedUsd: number | null;
  /** Routing effect: baseline minus the routed model's no-cache list cost. Negative when the routed model is pricier. */
  routeSavedUsd: number | null;
  /** baselineUsd - costUsd: what the user actually saved vs the single model. Can be negative. */
  savedUsd: number | null;
}

const r8 = (n: number) => Math.round(n * 1e8) / 1e8;

export interface TelemetryInput {
  model: string;
  pairId: string;
  pairLead?: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  upstreamCostUsd?: number | null;
  baselineOverrides?: Record<string, string>;
}

export function computeTelemetry(i: TelemetryInput): CallTelemetry {
  const inputTokens = Math.max(0, i.promptTokens || 0);
  const outputTokens = Math.max(0, i.completionTokens || 0);
  const cacheRead = Math.min(inputTokens, Math.max(0, i.cachedTokens || 0));
  const cacheWrite = Math.min(inputTokens - cacheRead, Math.max(0, i.cacheWriteTokens || 0));
  const uncached = inputTokens - cacheRead - cacheWrite;

  const price = modelPrice(i.model);
  let inputUsd: number | null = null;
  let outputUsd: number | null = null;
  let cacheReadUsd: number | null = null;
  let cacheWriteUsd: number | null = null;
  let pricedUsd: number | null = null;
  let noCacheUsd: number | null = null;
  if (price) {
    inputUsd = r8((uncached * price.inputUsd) / 1e6);
    outputUsd = r8((outputTokens * price.outputUsd) / 1e6);
    cacheReadUsd = r8((cacheRead * price.inputUsd * price.cacheReadX) / 1e6);
    cacheWriteUsd = r8((cacheWrite * price.inputUsd * price.cacheWriteX) / 1e6);
    pricedUsd = r8(inputUsd + outputUsd + cacheReadUsd + cacheWriteUsd);
    noCacheUsd = r8((inputTokens * price.inputUsd + outputTokens * price.outputUsd) / 1e6);
  }
  const upstream = i.upstreamCostUsd ?? null;
  const costUsd = upstream !== null && Number.isFinite(upstream) ? r8(upstream) : pricedUsd;

  const baselineModel = baselineModelFor(i.pairId, i.pairLead, i.baselineOverrides);
  const bPrice = modelPrice(baselineModel);
  const baselineUsd = bPrice ? r8((inputTokens * bPrice.inputUsd + outputTokens * bPrice.outputUsd) / 1e6) : null;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    uncachedInputTokens: uncached,
    reasoningTokens: Math.max(0, i.reasoningTokens || 0),
    inputUsd,
    outputUsd,
    cacheReadUsd,
    cacheWriteUsd,
    costUsd,
    baselineModel,
    baselineUsd,
    cacheSavedUsd: noCacheUsd !== null && pricedUsd !== null ? r8(noCacheUsd - pricedUsd) : null,
    routeSavedUsd: baselineUsd !== null && noCacheUsd !== null ? r8(baselineUsd - noCacheUsd) : null,
    savedUsd: baselineUsd !== null && costUsd !== null ? r8(baselineUsd - costUsd) : null,
  };
}

/* ====================================================================================
 * 5. Response headers + stream trailer
 * ==================================================================================== */

const fmtUsdHeader = (n: number | null) => (n === null ? "" : n.toFixed(6));

/** `x-albireo-route`, known before the upstream call returns. */
export function routeHeader(role: string, model: string): string {
  return `${role}; model=${model}`;
}

export function telemetryHeaders(t: CallTelemetry): Record<string, string> {
  const h: Record<string, string> = {
    "x-albireo-tokens-in": String(t.inputTokens),
    "x-albireo-tokens-out": String(t.outputTokens),
    "x-albireo-cache-read": String(t.cacheReadTokens),
    "x-albireo-cache-write": String(t.cacheWriteTokens),
  };
  if (t.costUsd !== null) h["x-albireo-cost-usd"] = fmtUsdHeader(t.costUsd);
  if (t.baselineUsd !== null) h["x-albireo-baseline-usd"] = fmtUsdHeader(t.baselineUsd);
  if (t.baselineModel) h["x-albireo-baseline-model"] = t.baselineModel;
  if (t.savedUsd !== null) h["x-albireo-saved-usd"] = fmtUsdHeader(t.savedUsd);
  return h;
}

export const TELEMETRY_EXPOSE_HEADERS =
  "x-albireo-route, x-albireo-tokens-in, x-albireo-tokens-out, x-albireo-cache-read, x-albireo-cache-write, x-albireo-cost-usd, x-albireo-baseline-usd, x-albireo-baseline-model, x-albireo-saved-usd";

/**
 * Streams send headers before usage exists, so the same numbers go in one SSE comment line after
 * the upstream's last event. SSE comments (lines starting with ":") are ignored by spec-compliant
 * clients (OpenAI and Anthropic SDKs, and OpenRouter itself sends ": OPENROUTER PROCESSING").
 */
export function telemetrySseComment(role: string, model: string, t: CallTelemetry): string {
  const payload = {
    route: role,
    model,
    tokensIn: t.inputTokens,
    tokensOut: t.outputTokens,
    cacheRead: t.cacheReadTokens,
    cacheWrite: t.cacheWriteTokens,
    reasoning: t.reasoningTokens,
    costUsd: t.costUsd,
    baselineModel: t.baselineModel,
    baselineUsd: t.baselineUsd,
    savedUsd: t.savedUsd,
  };
  return `: x-albireo-usage ${JSON.stringify(payload)}\n\n`;
}

/* ====================================================================================
 * 6. Published per-pair rates (what users are charged on credits), for ops margin.
 * ==================================================================================== */

// Euros per 1M tokens from src/pricing.html (#rates and #constellations). Keep in sync with that page.
export const PAIR_RATES_EUR: Record<string, { input: number; output: number }> = {
  "albireo/mira": { input: 0.25, output: 0.95 },
  "albireo/altair": { input: 0.4, output: 1.5 },
  "albireo/vega": { input: 0.65, output: 3.1 },
  "albireo/deneb": { input: 1.0, output: 4.65 },
  "albireo/rigel": { input: 1.95, output: 8.4 },
  "albireo/sirius": { input: 4.35, output: 21.65 },
  "albireo/anthropic-i": { input: 1.25, output: 6.05 },
  "albireo/anthropic-ii": { input: 3.65, output: 18.1 },
  "albireo/openai-i": { input: 2.95, output: 14.75 },
  "albireo/openai-ii": { input: 0.65, output: 3.2 },
  "albireo/google-i": { input: 1.9, output: 9.3 },
  "albireo/google-ii": { input: 0.65, output: 3.85 },
  "albireo/meta-i": { input: 2.0, output: 8.55 },
  "albireo/meta-ii": { input: 0.45, output: 1.55 },
  "albireo/zai-i": { input: 0.4, output: 1.2 },
  "albireo/qwen-i": { input: 0.45, output: 1.4 },
  "albireo/minimax-i": { input: 0.35, output: 1.25 },
  "albireo/tencent-i": { input: 0.2, output: 0.5 },
  "albireo/thinking-machines-i": { input: 0.1, output: 0.25 },
};

/** Default EUR→USD rate for ops margin when EUR_USD is unset. */
export const DEFAULT_EUR_USD = 1.16;

export function chargedUsd(pairId: string, inputTokens: number, outputTokens: number, eurUsd = DEFAULT_EUR_USD): number | null {
  const r = PAIR_RATES_EUR[normPair(pairId)];
  if (!r) return null;
  return r8(((inputTokens * r.input + outputTokens * r.output) / 1e6) * eurUsd);
}

/* ====================================================================================
 * 7. Small helpers shared by the APIs
 * ==================================================================================== */

export const RANGES: Record<string, number> = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };

export function rangeStart(range: string | null, now = Date.now()): { range: string; since: string } {
  const r = range && RANGES[range] ? range : "7d";
  return { range: r, since: new Date(now - RANGES[r]).toISOString() };
}

/** Nearest-rank percentile of an ascending array. */
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

export function encodeCursor(createdAt: string, id: string): string {
  return btoa(`${createdAt}|${id}`).replace(/=+$/, "");
}

export function decodeCursor(c: string | null): { createdAt: string; id: string } | null {
  if (!c) return null;
  try {
    const [createdAt, id] = atob(c).split("|");
    if (!createdAt || !id || !/^\d{4}-\d\d-\d\dT/.test(createdAt)) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}
