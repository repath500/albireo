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

// Curated selectable models for custom `albireo/sky` pairs (15 Leads + 15 Sidekicks + Constellations).
export const SKY_MODELS = [
  // 15 Leads
  "openai/gpt-6-astra",
  "anthropic/claude-fable-5.2",
  "anthropic/claude-opus-5.5",
  "google/gemini-4-neon",
  "google/gemini-4-argon",
  "openai/gpt-6.1-sol",
  "anthropic/claude-sonnet-5.5",
  "qwen/qwen4-max",
  "z-ai/glm-5.3",
  "z-ai/glm-5.4",
  "stepfun/step-5",
  "thinkingmachines/inkling",
  "minimax/minimax-m4",
  "nvidia/nemotron-3-ultra:free",
  "baidu/ernie-5.5-flash-preview:free",
  // 15 Sidekicks
  "z-ai/glm-5.3-flashx",
  "deepseek/deepseek-v4.1-flash",
  "thinkingmachines/inkling-2-small",
  "anthropic/claude-haiku-5.5",
  "openai/gpt-6-luna",
  "inception/mercury-3",
  "laguna/laguna-s-2.1",
  "particle-ai/particle-1",
  "qwen/qwen4-35b-a3b",
  "z-ai/glm-5.3-prime",
  "inception/mercury-2.5",
  "thinkingmachines/inkling-2-mini",
  "particle-ai/particle-1:free",
  "recursive/flint-v1.1:free",
  "nvidia/nemotron-3.5-super-vl:free",
];

export const EFFORTS = new Set(["low", "medium", "high"]);

export function resolvePairKey(modelParam: string): { key: string; inlineSky?: { lead: string; sidekick: string } } {
  const raw = (modelParam || "albireo/free").trim();
  const stripped = raw.startsWith("albireo/") ? raw.slice("albireo/".length) : raw;
  if (stripped.startsWith("sky:")) {
    const parts = stripped.slice(4).split("+");
    if (parts.length === 2 && parts[0].includes("/") && parts[1].includes("/")) {
      return { key: "sky", inlineSky: { lead: parts[0].trim(), sidekick: parts[1].trim() } };
    }
  }
  return { key: stripped.toLowerCase() };
}
