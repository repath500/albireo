// Albireo model catalog: free pairs, 6 star tiers, 13 Constellations (single-lab editions), and sky defaults.

export interface FusionPair {
  id: string;
  group: "free" | "star" | "constellation";
  label: string;
  lead: string;
  sidekick: string;
}

export const PAIRS: Record<string, FusionPair> = {
  // Free tier pairs (OpenRouter free endpoints)
  "free": {
    id: "albireo/free",
    group: "free",
    label: "Free Default",
    lead: "nvidia/nemotron-3-ultra:free",
    sidekick: "particle-ai/particle-1:free",
  },
  "free-agent": {
    id: "albireo/free-agent",
    group: "free",
    label: "Free Agent",
    lead: "nvidia/nemotron-3-ultra:free",
    sidekick: "recursive/flint-v1.1:free",
  },
  "free-vision": {
    id: "albireo/free-vision",
    group: "free",
    label: "Free Vision",
    lead: "nvidia/nemotron-3.5-super-vl:free",
    sidekick: "google/gemma-4-31b-it:free",
  },

  // Six main Star tiers
  "mira": {
    id: "albireo/mira",
    group: "star",
    label: "Mira",
    lead: "minimax/minimax-m4",
    sidekick: "thinkingmachines/inkling-2-mini",
  },
  "altair": {
    id: "albireo/altair",
    group: "star",
    label: "Altair",
    lead: "z-ai/glm-5.4",
    sidekick: "particle-ai/particle-1",
  },
  "vega": {
    id: "albireo/vega",
    group: "star",
    label: "Vega",
    lead: "anthropic/claude-sonnet-5.5",
    sidekick: "qwen/qwen4-35b-a3b",
  },
  "deneb": {
    id: "albireo/deneb",
    group: "star",
    label: "Deneb",
    lead: "google/gemini-4-neon",
    sidekick: "thinkingmachines/inkling-2-small",
  },
  "rigel": {
    id: "albireo/rigel",
    group: "star",
    label: "Rigel",
    lead: "anthropic/claude-opus-5.5",
    sidekick: "z-ai/glm-5.4",
  },
  "sirius": {
    id: "albireo/sirius",
    group: "star",
    label: "Sirius",
    lead: "anthropic/claude-fable-5.2",
    sidekick: "google/gemini-4-neon",
  },

  // Constellations: 13 single-lab editions
  "meta-i": {
    id: "albireo/meta-i",
    group: "constellation",
    label: "Meta I",
    lead: "meta/muse-wonder",
    sidekick: "meta/muse-spark-1.3",
  },
  "meta-ii": {
    id: "albireo/meta-ii",
    group: "constellation",
    label: "Meta II",
    lead: "meta/muse-spark-1.3",
    sidekick: "meta/muse-ember",
  },
  "zai-i": {
    id: "albireo/zai-i",
    group: "constellation",
    label: "Z.ai I",
    lead: "z-ai/glm-5.4",
    sidekick: "z-ai/glm-5.3-flash",
  },
  "qwen-i": {
    id: "albireo/qwen-i",
    group: "constellation",
    label: "Qwen I",
    lead: "qwen/qwen4-max",
    sidekick: "qwen/qwen4-35b-a3b",
  },
  "thinking-machines-i": {
    id: "albireo/thinking-machines-i",
    group: "constellation",
    label: "Thinking Machines I",
    lead: "thinkingmachines/inkling-2-small",
    sidekick: "thinkingmachines/inkling-2-mini",
  },
  "openai-i": {
    id: "albireo/openai-i",
    group: "constellation",
    label: "OpenAI I",
    lead: "openai/gpt-6.2-astra",
    sidekick: "openai/gpt-6.1-terra",
  },
  "openai-ii": {
    id: "albireo/openai-ii",
    group: "constellation",
    label: "OpenAI II",
    lead: "openai/gpt-6.2-sol",
    sidekick: "openai/gpt-6-luna",
  },
  "anthropic-i": {
    id: "albireo/anthropic-i",
    group: "constellation",
    label: "Anthropic I",
    lead: "anthropic/claude-opus-5.5",
    sidekick: "anthropic/claude-haiku-5.5",
  },
  "anthropic-ii": {
    id: "albireo/anthropic-ii",
    group: "constellation",
    label: "Anthropic II",
    lead: "anthropic/claude-fable-5.2",
    sidekick: "anthropic/claude-sonnet-5.5",
  },
  "google-i": {
    id: "albireo/google-i",
    group: "constellation",
    label: "Google I",
    lead: "google/gemini-4-neon",
    sidekick: "google/gemini-4-hydrogen",
  },
  "google-ii": {
    id: "albireo/google-ii",
    group: "constellation",
    label: "Google II",
    lead: "google/gemini-4-hydrogen",
    sidekick: "google/gemini-3.5-flash-lite",
  },
  "minimax-i": {
    id: "albireo/minimax-i",
    group: "constellation",
    label: "MiniMax I",
    lead: "minimax/minimax-m4",
    sidekick: "minimax/minimax-m3.1-flash",
  },
  "tencent-i": {
    id: "albireo/tencent-i",
    group: "constellation",
    label: "Tencent I",
    lead: "tencent/hy4",
    sidekick: "tencent/hy4-flash",
  },
};

/* ---------- Sidekick guardrails ----------
 * Applied only when the router sends a turn to the Sidekick. Tuned from the 8 Dec 2026 Vega stress
 * run (bench/results_vega_stress): a passing Qwen answer used 18,516 output tokens and took 92.5 s,
 * while the runaway calls hit the 24,576-token cap or ran 218 to 227 s and failed. Provider choices
 * come from 9 Qwen calls, so treat them as provisional and re-check them with each benchmark run.
 */
export interface SidekickPolicy {
  /** Upper bound on output tokens for a Sidekick turn; lowers the client's value, never raises it. */
  maxOutputTokens: number;
  /** When the client's own cap is below this, the Sidekick would truncate, so the turn goes to the Lead. */
  minOutputTokens?: number;
  /** Steps down reasoning-heavy Sidekicks (e.g. Particle-1) unless client explicitly set x-albireo-effort. */
  defaultEffort?: "low" | "medium" | "high";
  /** Deadline for a non-streaming Sidekick turn. */
  timeoutMs: number;
  /** Fast TTFT header deadline for streaming Sidekicks so dead/queued hosts fail over to Lead in 15s. */
  streamHeaderTimeoutMs: number;
  /** OpenRouter provider routing preferences for this Sidekick model. */
  provider?: Record<string, unknown>;
}

// Throughput-first routing prevents OpenRouter from picking slow 20 tok/s hosts,
// and a 15s streaming header deadline avoids 2-minute stalls on queued providers.
export const DEFAULT_SIDEKICK_POLICY: SidekickPolicy = {
  maxOutputTokens: 32768,
  timeoutMs: 120_000,
  streamHeaderTimeoutMs: 15_000,
  provider: { sort: "throughput", allow_fallbacks: true },
};

export const SIDEKICK_POLICIES: Record<string, Partial<SidekickPolicy>> = {
  "qwen/qwen4-35b-a3b": {
    maxOutputTokens: 20480,
    provider: {
      order: ["alibaba", "venice", "primeintellect"],
      ignore: ["morph", "akashml"],
      sort: "throughput",
      allow_fallbacks: true,
    },
  },
  // Particle-1 writes 13k–22k reasoning tokens at medium effort (~70 s). Stepping default Sidekick
  // effort to low cuts latency 3-5x without truncating output.
  "particle-ai/particle-1": {
    minOutputTokens: 8192,
    defaultEffort: "low",
    provider: { sort: "throughput", allow_fallbacks: true },
  },
  "particle-ai/particle-1:free": {
    minOutputTokens: 8192,
    defaultEffort: "low",
    provider: { sort: "throughput", allow_fallbacks: true },
  },
  // Pin fast hosts (Prime Intellect 144 tok/s, DeepInfra 122 tok/s) to eliminate 28-32s tail stalls.
  // Mira stress run hit 4x 120s stalls on inkling-2-mini; cap non-stream timeout to 60s and step
  // default effort to low so Sidekick + Lead fallback never exceeds client timeouts.
  "thinkingmachines/inkling-2-mini": {
    defaultEffort: "low",
    timeoutMs: 60_000,
    provider: { order: ["primeintellect", "deepinfra"], sort: "throughput", allow_fallbacks: true },
  },
  "thinkingmachines/inkling-2-small": {
    provider: { order: ["primeintellect", "deepinfra"], sort: "throughput", allow_fallbacks: true },
  },
};

export function sidekickPolicy(model: string): SidekickPolicy {
  return { ...DEFAULT_SIDEKICK_POLICY, ...(SIDEKICK_POLICIES[model] || {}) };
}

/** Models that honor explicit `cache_control: { type: "ephemeral" }` breakpoints on Anthropic/OpenRouter. */
export function supportsExplicitCacheControl(model: string): boolean {
  const m = model.toLowerCase();
  return m.startsWith("anthropic/") || m.startsWith("google/gemini");
}

export interface SkyModelInfo {
  slug: string;
  id: string;
  name: string;
  roleHint: "lead" | "sidekick";
  inputUsd: number;
  outputUsd: number;
  supportsTools: boolean;
  freeOnly?: boolean;
}

// Curated Sky catalog (15 Leads + 15 Sidekicks) with pricing & tool-calling metadata for guardrails.
export const SKY_CATALOG: SkyModelInfo[] = [
  // 15 Leads
  { slug: "gpt-6-astra", id: "openai/gpt-6-astra", name: "GPT-6 Astra", roleHint: "lead", inputUsd: 10.0, outputUsd: 50.0, supportsTools: true },
  { slug: "fable-5.2", id: "anthropic/claude-fable-5.2", name: "Fable 5.2", roleHint: "lead", inputUsd: 8.0, outputUsd: 40.0, supportsTools: true },
  { slug: "opus-5.5", id: "anthropic/claude-opus-5.5", name: "Opus 5.5", roleHint: "lead", inputUsd: 4.0, outputUsd: 20.0, supportsTools: true },
  { slug: "gemini-4-neon", id: "google/gemini-4-neon", name: "Gemini 4 Neon", roleHint: "lead", inputUsd: 3.0, outputUsd: 15.0, supportsTools: true },
  { slug: "gemini-4-argon", id: "google/gemini-4-argon", name: "Gemini 4 Argon", roleHint: "lead", inputUsd: 2.0, outputUsd: 10.0, supportsTools: true },
  { slug: "gpt-6.1-sol", id: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol", roleHint: "lead", inputUsd: 2.0, outputUsd: 10.0, supportsTools: true },
  { slug: "sonnet-5.5", id: "anthropic/claude-sonnet-5.5", name: "Sonnet 5.5", roleHint: "lead", inputUsd: 2.0, outputUsd: 10.0, supportsTools: true },
  { slug: "qwen4-max", id: "qwen/qwen4-max", name: "Qwen4 Max", roleHint: "lead", inputUsd: 1.43, outputUsd: 4.28, supportsTools: true },
  { slug: "glm-5.3", id: "z-ai/glm-5.3", name: "GLM 5.3", roleHint: "lead", inputUsd: 1.4, outputUsd: 4.4, supportsTools: true },
  { slug: "glm-5.4", id: "z-ai/glm-5.4", name: "GLM 5.4", roleHint: "lead", inputUsd: 1.2, outputUsd: 4.0, supportsTools: true },
  { slug: "step-5", id: "stepfun/step-5", name: "Step 5", roleHint: "lead", inputUsd: 1.0, outputUsd: 2.7, supportsTools: true },
  { slug: "inkling", id: "thinkingmachines/inkling", name: "Inkling", roleHint: "lead", inputUsd: 0.95, outputUsd: 4.05, supportsTools: true },
  { slug: "minimax-m4", id: "minimax/minimax-m4", name: "MiniMax M4", roleHint: "lead", inputUsd: 0.8, outputUsd: 3.1, supportsTools: true },
  { slug: "nemotron-3-ultra", id: "nvidia/nemotron-3-ultra:free", name: "Nemotron 3 Ultra (free)", roleHint: "lead", inputUsd: 0, outputUsd: 0, supportsTools: true, freeOnly: true },
  { slug: "ernie-5.5-flash", id: "baidu/ernie-5.5-flash-preview:free", name: "ERNIE-5.5-Flash-Preview (free)", roleHint: "lead", inputUsd: 0, outputUsd: 0, supportsTools: true, freeOnly: true },
  // 15 Sidekicks
  { slug: "glm-5.3-flashx", id: "z-ai/glm-5.3-flashx", name: "GLM 5.3 FlashX", roleHint: "sidekick", inputUsd: 0.37, outputUsd: 1.25, supportsTools: true },
  { slug: "deepseek-v4.1-flash", id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", roleHint: "sidekick", inputUsd: 0.195, outputUsd: 0.66, supportsTools: true },
  { slug: "inkling-2-small", id: "thinkingmachines/inkling-2-small", name: "Inkling-2-Small", roleHint: "sidekick", inputUsd: 0.15, outputUsd: 0.5, supportsTools: true },
  { slug: "haiku-5.5", id: "anthropic/claude-haiku-5.5", name: "Haiku 5.5", roleHint: "sidekick", inputUsd: 0.1, outputUsd: 0.5, supportsTools: true },
  { slug: "gpt-6-luna", id: "openai/gpt-6-luna", name: "GPT-6 Luna", roleHint: "sidekick", inputUsd: 0.1, outputUsd: 0.5, supportsTools: true },
  { slug: "mercury-3", id: "inception/mercury-3", name: "Mercury 3", roleHint: "sidekick", inputUsd: 0.1, outputUsd: 0.35, supportsTools: true },
  { slug: "laguna-s-2.1", id: "laguna/laguna-s-2.1", name: "Laguna S 2.1", roleHint: "sidekick", inputUsd: 0.09, outputUsd: 0.18, supportsTools: true },
  { slug: "particle-1", id: "particle-ai/particle-1", name: "Particle-1", roleHint: "sidekick", inputUsd: 0.07, outputUsd: 0.5, supportsTools: true },
  { slug: "qwen4-35b-a3b", id: "qwen/qwen4-35b-a3b", name: "Qwen4 35B A3B", roleHint: "sidekick", inputUsd: 0.06, outputUsd: 0.36, supportsTools: true },
  { slug: "glm-5.3-prime", id: "z-ai/glm-5.3-prime", name: "GLM 5.3 Prime", roleHint: "sidekick", inputUsd: 0.06, outputUsd: 0.2, supportsTools: true },
  { slug: "mercury-2.5", id: "inception/mercury-2.5", name: "Mercury 2.5", roleHint: "sidekick", inputUsd: 0.04, outputUsd: 0.15, supportsTools: true },
  { slug: "inkling-2-mini", id: "thinkingmachines/inkling-2-mini", name: "Inkling-2-Mini", roleHint: "sidekick", inputUsd: 0.026, outputUsd: 0.105, supportsTools: true },
  { slug: "particle-1-free", id: "particle-ai/particle-1:free", name: "Particle-1 (free)", roleHint: "sidekick", inputUsd: 0, outputUsd: 0, supportsTools: true, freeOnly: true },
  { slug: "flint-1.1-free", id: "recursive/flint-v1.1:free", name: "Recursive Flint 1.1 (free)", roleHint: "sidekick", inputUsd: 0, outputUsd: 0, supportsTools: true, freeOnly: true },
  { slug: "nemotron-3.5-vl-free", id: "nvidia/nemotron-3.5-super-vl:free", name: "Nemotron 3.5 Super VL (free)", roleHint: "sidekick", inputUsd: 0, outputUsd: 0, supportsTools: true, freeOnly: true },
];

export const SKY_MODELS = SKY_CATALOG.map((m) => m.id);
export const DIALS = new Set(["eco", "balanced", "max"]);
export const SOURCES = new Set(["credits", "byok", "connect"]);
export const EFFORTS = new Set(["low", "medium", "high"]);

const BY_SLUG_OR_ID = new Map<string, SkyModelInfo>();
for (const m of SKY_CATALOG) {
  BY_SLUG_OR_ID.set(m.slug.toLowerCase(), m);
  BY_SLUG_OR_ID.set(m.id.toLowerCase(), m);
}

export function findSkyModel(ref: string): SkyModelInfo | undefined {
  return BY_SLUG_OR_ID.get(ref.trim().toLowerCase());
}

export function checkSkyGuardrails(leadId: string, sidekickId: string): { ok: boolean; error?: string; warnings: string[] } {
  const lead = findSkyModel(leadId);
  const sidekick = findSkyModel(sidekickId);
  const warnings: string[] = [];
  if (lead && !lead.supportsTools) return { ok: false, error: `${lead.name} cannot call tools and is blocked from Sky.`, warnings };
  if (sidekick && !sidekick.supportsTools) return { ok: false, error: `${sidekick.name} cannot call tools and is blocked from Sky.`, warnings };
  if (lead?.freeOnly || sidekick?.freeOnly) {
    return { ok: false, error: "Free models rotate too often for saved Sky pairs. Use albireo/free instead.", warnings };
  }
  if (lead && sidekick && sidekick.outputUsd >= lead.outputUsd && lead.outputUsd > 0) {
    warnings.push(`${sidekick.name} ($${sidekick.outputUsd}/M out) costs as much as or more than ${lead.name} ($${lead.outputUsd}/M out) — this pair will not save money.`);
  }
  return { ok: true, warnings };
}

export function resolvePairKey(modelParam: string): {
  key: string;
  skySlug?: string;
  inlineSky?: { lead: string; sidekick: string };
} {
  const raw = (modelParam || "albireo/free").trim();

  // Support `sky/opus-5.5+haiku-5.5` (inline) or `sky/my-stack` (saved named pair)
  if (raw.startsWith("sky/")) {
    const rest = raw.slice(4).trim();
    if (rest.includes("+")) {
      const [a, b] = rest.split("+").map((s) => s.trim());
      const lead = findSkyModel(a)?.id || (a.includes("/") ? a : "");
      const sidekick = findSkyModel(b)?.id || (b.includes("/") ? b : "");
      if (lead && sidekick) return { key: "sky", inlineSky: { lead, sidekick } };
    }
    if (/^[a-z0-9][a-z0-9-]{0,39}$/i.test(rest)) {
      return { key: "sky", skySlug: rest.toLowerCase() };
    }
  }

  const stripped = raw.startsWith("albireo/") ? raw.slice("albireo/".length) : raw;
  if (stripped.startsWith("sky:")) {
    const parts = stripped.slice(4).split("+");
    if (parts.length === 2 && parts[0].includes("/") && parts[1].includes("/")) {
      return { key: "sky", inlineSky: { lead: parts[0].trim(), sidekick: parts[1].trim() } };
    }
  }
  return { key: stripped.toLowerCase() };
}
