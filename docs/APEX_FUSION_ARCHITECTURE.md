# Apex Fusion: Quality-First Multi-Model Architecture, Tiers & Unit Economics

> **The core inversion:** Standard Albireo Fusion is an **OR-gate** (route ~70% of turns to a cheap Sidekick, ~30% to a Lead → **1.0×** compute, **37–65% cheaper** than the Lead). **Apex Fusion** is an **AND-gate** (run parallel solvers, verifiers, and a Chair/Lead synthesizer on the *same* request → **2.2×–4.8×** compute, engineered to **beat its own strongest Lead**).

---

## 1. Fundamental Backend Architecture (Why It Must Be Separate from `worker/gateway.ts`)

Current Albireo (`worker/gateway.ts`) is a stateless turn-level proxy: it picks one upstream model, streams its response straight through, and only falls back if the stream fails before first token. That cannot beat the Lead because once a token is streamed, it cannot be retracted or verified.

**Apex Fusion** requires a dedicated stateful inference engine behind new model IDs (e.g., `albireo/apex-*` or `apex/*`), reusing Albireo's existing auth, OpenRouter/BYOK credentials, telemetry (`worker/telemetry.ts`), and catalog (`worker/catalog.ts`), while running on **Cloudflare Durable Objects + Cloudflare Workflows** (the `cloudflare/agents` `Agent` + `AgentWorkflow` pattern):

```
Client Request (albireo/apex-*)
        │
        ▼
┌──────────────────────────────────────────────────────────┐
│  Apex Coordinator (Durable Object + AgentWorkflow)       │
│  Owns: runId, budget cap, deadline, candidate store,     │
│        evidence log, cancellation & final release        │
└──────┬───────────────────────────────────────────┬───────┘
       │                                           │
       ▼ (Stage 1: Blind Parallel Fan-Out)         │
┌─────────────────────────────────────────┐        │
│  Arch A (Swarm): K=3 same-model workers │        │
│    • Staggered 150ms for cache warm-up  │        │
│    • Diverse lenses / Map-Reduce split  │        │
│  Arch B (Council): 3–4 cross-lab models │        │
│    • Zero shared context (anti-anchor)  │        │
│    • Uncorrelated failure modes         │        │
└──────┬──────────────────────────────────┘        │
       │                                           │
       ▼ (Stage 2: Verification & Disagreement Gate)
┌─────────────────────────────────────────┐        │
│  1. Deterministic / Sandbox / Tool Gate │        │
│     (unit tests, math exec, web verify) │        │
│  2. Fast Diff & Claim Extractor         │        │
│     • Full consensus → Fast-path synth  │        │
│     • Material conflict → Targeted      │        │
│       anonymized cross-critique (1 rnd) │        │
└──────┬──────────────────────────────────┘        │
       │                                           │
       ▼ (Stage 3: Chair Synthesis & Reversibility Guard)
┌─────────────────────────────────────────┐        │
│  Lead / Chair receives:                 │        │
│    • Original prompt + user constraints │        │
│    • Anonymized candidates (A, B, C)    │        │
│    • Verification evidence & conflicts  │        │
│  Synthesizes final answer OR selects    │        │
│  highest-verified raw candidate.        │        │
│  Invariant: Never ship a synthesis that │        │
│  fails a check a raw candidate passed.  │        │
└──────┬──────────────────────────────────┘        │
       ▼                                           ▼
  Single Final Answer (API)            Live Progress Events (Workspace/Orbit)
```

### Two Distinct Execution Topologies

| Topology | Used By | Why It Beats the Lead Alone | Key Engineering Lever |
|---|---|---|---|
| **Arch A: Lead + Worker Swarm** | Tiers 1–3 & all 3 Single-Lab Super-Constellations | Parallel search (`K=3` diverse strategies or Map-Reduce subtasks) expands candidate coverage; Lead acts as high-precision judge + synthesizer rather than single-shot drafter. | **Same-Model Prefix Cache Sharing:** Stagger Worker 1 by ~150ms (or pre-warm cache) so Workers 2 & 3 pay `0.05×–0.10×` cache-read input instead of full prefill. |
| **Arch B: Cross-Lab Frontier Council** | Tier 4 (`Fable 5.2` council) & Tier 5 (`GPT-6.2-Astra` council) | Frontier labs have **decorrelated blind spots** (different pretraining corpora, RLHF/RLVR post-training, and reasoning traces). Blind parallel solving + anonymized peer review + Chair synthesis beats any single lab's flagship. | **Anti-Groupthink Protocol:** Strictly blind Stage 1 + anonymized Stage 2 (`Candidate A/B/C`, randomized order to eliminate position/self-preference bias) + adaptive critique (skip debate when consensus is reached). |

---

## 2. Live Model Unit Costs (OpenRouter API, 10 Dec 2026)

Fetched directly from `https://openrouter.ai/api/v1/models` (USD per 1M tokens):

| Model | OpenRouter ID | Input / 1M | Output / 1M | Notes |
|---|---|---:|---:|---|
| **GLM 5.4** | `z-ai/glm-5.4` | $1.40 | $4.40 | *Note: `worker/catalog.ts` still lists $1.20/$4.00; update telemetry.* |
| **Muse Ember 1.1** | `meta/muse-ember` / `meta/muse-ember-1.1:free` | $0.10 *(or $0 free)* | $0.50 *(or $0 free)* | `1.1:free` is $0 rate-limited preview; production SLA budgets paid `muse-ember` ($0.10/$0.50). |
| **Gemini 4 Hydrogen** | `google/gemini-4-hydrogen` | $1.50 | $7.50 | Fast Google reasoning worker. |
| **Gemini 4 Neon** | `google/gemini-4-neon` | $3.00 | $15.00 | Strong Google generalist & 1M context. |
| **Gemini 4 Carbon** | `google/gemini-4-carbon` | $4.00 | $20.00 | Google flagship. |
| **Claude Sonnet 5.5** | `anthropic/claude-sonnet-5.5` | $2.00 | $10.00 | High-signal Anthropic worker / councilor. |
| **Claude Opus 5.5** | `anthropic/claude-opus-5.5` | $4.00 | $20.00 | Deep Anthropic reasoning & coding. |
| **Claude Fable 5.2** | `anthropic/claude-fable-5.2` | $8.00 | $40.00 | Anthropic ultra-flagship. |
| **GPT-6.2 Sol** | `openai/gpt-6.2-sol` | $2.00 | $10.00 | Fast OpenAI reasoning workhorse. |
| **GPT-6.2 Astra** | `openai/gpt-6.2-astra` | $8.00 | $40.00 | OpenAI flagship *(down from $10/$50 on `gpt-6-astra`)*. |
| **Muse Wonder** | `meta/muse-wonder` | $4.00 | $20.00 | Meta frontier flagship. |

---

## 3. How the Cost Split Works (Replacing the 70/30 Economy Formula)

In Economy Fusion, `Cost = 0.30 × Lead + 0.70 × Sidekick` because total token volume is **1.0×**.  
In **Apex Fusion**, every 1M user-visible tokens triggers **multiple upstream calls**, so pricing is governed by **Compute Expansion Weights** rather than a 100% split:

### Arch A (Lead + Group of `K=3` Same-Model Workers)
- **Adaptive Worker Dispatch (`K_eff = 2.5`):** Simple turns dispatch `2` workers; hard turns dispatch `3` (plus optional targeted retry).
- **Upstream Token Formula (per 1M user-visible tokens):**
  - **Uncached Input:** `1.30 × Lead_in + 2.50 × Worker_in` *(3.80× total upstream input; **34% Lead / 66% Workers**)*
  - **Cache-Optimized Input (production):** `1.30 × Lead_in + 1.35 × Worker_in` *(Worker 1 warms prefix cache; Workers 2–3 read cache at ~0.10×)*
  - **Output (reasoning-inclusive):** `1.10 × Lead_out + 2.20 × Worker_out` *(3.30× total upstream output; **33% Lead / 67% Workers**)*

### Arch B (4-Model Cross-Lab Council — Extra-High Reasoning)
- **Standard Council (Chair synthesizes 3 blind Councilors):**
  - Each of the 3 Councilors runs `1.0×` blind solve + `0.20×` adaptive cross-critique on disagreement (`1.20×` in / `1.15×` out each).
  - Chair runs `1.40×` in (prompt + condensed candidate briefs + evidence) and `1.15×` out (final verified synthesis).
  - **Formula:** `In = 1.40 × Chair_in + 1.20 × Σ(Councilors_in)` | `Out = 1.15 × Chair_out + 1.15 × Σ(Councilors_out)`.
- **Ultra-Apex Mode ("Blind Chair" — maximum anti-anchoring):**
  - Chair *also* produces an independent blind solve before seeing the 3 Councilors (`+1.0× Chair_in / +1.0× Chair_out`).
- **Extra-High Reasoning (`xhigh`) Note:** Per Albireo's billing convention, reasoning tokens bill as output at the tier's rate. Under `xhigh` effort, each model generates ~2–3× more thinking tokens per task than `medium`, so **hard per-branch reasoning budgets** (e.g., `max_reasoning_tokens`) must be enforced in the Coordinator.

---

## 4. Complete Tier & Constellation Pricing Matrix (USD per 1M User-Visible Tokens)

### A. The 5 Main Apex Tiers

| Tier | Composition | Topology | Lead Solo ($/1M in/out) | Raw Upstream Cost ($/1M in/out) | Cache-Opt Input | Retail (+10% margin) | Cost vs Lead Solo |
|---|---|---|---|---:|---:|---:|---:|
| **Apex 1** *(Budget Swarm)* | **GLM-5.4** + 3× **Muse Ember 1.1** *(paid rate)* | Arch A | $1.40 / $4.40 | **$2.07 / $5.94** *(or $1.82/$4.84 on `:free`)* | $1.95 | **$2.28 / $6.53** | 1.48× in / 1.35× out |
| **Apex 2** *(Fast Frontier)* | **Gemini 4 Neon** + 3× **Gemini 4 Hydrogen** | Arch A | $3.00 / $15.00 | **$7.65 / $33.00** | $5.93 | **$8.42 / $36.30** | 2.55× in / 2.20× out |
| **Apex 3** *(Engineering)* | **Opus 5.5** + 3× **Sonnet 5.5** | Arch A | $4.00 / $20.00 | **$10.20 / $44.00** | $7.90 | **$11.22 / $48.40** | 2.55× in / 2.20× out |
| **Apex 4** *(xhigh Council)* | **Fable 5.2** + **Neon**, **GPT-6.2-Sol**, **Sonnet 5.5** | Arch B | $8.00 / $40.00 | **$19.60 / $86.25** *(Blind Chair: $27.60/$126.25)* | — *(cross-lab)* | **$21.56 / $94.88** *(Max: $30.36/$138.88)* | 2.45× in / 2.16× out *(Max: 3.45×/3.16×)* |
| **Apex 5** *(World-Best)* | **GPT-6.2-Astra** + **Muse Wonder**, **Fable 5.2**, **Carbon** | Arch B | $8.00 / $40.00 | **$30.40 / $138.00** *(Blind Chair: $38.40/$178.00)* | — *(cross-lab)* | **$33.44 / $151.80** *(Max: $42.24/$195.80)* | 3.80× in / 3.45× out *(Max: 4.80×/4.45×)* |

### B. The 3 Single-Lab Super-Constellations (Homogeneous-Lab Swarms)

| Constellation | Lab | Composition | Lead Solo ($/1M) | Raw Upstream Cost ($/1M in/out) | Cache-Opt Input | Retail (+10% margin) | Cost vs Lead Solo |
|---|---|---|---|---:|---:|---:|---:|
| **Anthropic Apex I** | Anthropic | **Fable 5.2** + 3× **Opus 5.5** | $8.00 / $40.00 | **$20.40 / $88.00** | $15.80 | **$22.44 / $96.80** | 2.55× in / 2.20× out |
| **Anthropic Apex II** | Anthropic | **Opus 5.5** + 3× **Sonnet 5.5** | $4.00 / $20.00 | **$10.20 / $44.00** | $7.90 | **$11.22 / $48.40** | 2.55× in / 2.20× out |
| **OpenAI Apex** | OpenAI | **GPT-6.2-Astra** + 3× **GPT-6.2-Sol** | $8.00 / $40.00 | **$15.40 / $66.00** | $13.10 | **$16.94 / $72.60** | 1.93× in / 1.65× out |
| **Google Apex** | Google | **Gemini 4 Carbon** + 3× **Gemini 4 Neon** | $4.00 / $20.00 | **$12.70 / $55.00** | $9.25 | **$13.97 / $60.50** | 3.17× in / 2.75× out |

> **Pricing insight:** Notice how **Apex 1 (`GLM-5.4 + 3× Muse Ember`)** costs only **$2.28 / $6.53** retail (barely 1.4× GLM-5.4 solo, and cheaper than solo Gemini 4 Neon!), making it the ideal high-volume "everyday Apex" tier. Meanwhile **OpenAI Apex (`Astra + 3× Sol`)** is only **1.65×–1.93×** Astra solo because `GPT-6.2-Sol` is 4× cheaper than `Astra`, giving huge parallel exploration leverage per dollar!

---

## 5. Open-Source (OSS) Projects Albireo Should Leverage

Rather than reinventing orchestration, ranking, and evaluation from scratch, Albireo can directly adopt or port patterns from these proven OSS projects:

### 1. Core Orchestration & Runtime (Directly Usable in Albireo's Cloudflare Stack)
- **[`cloudflare/agents`](https://github.com/cloudflare/agents)** (TypeScript, MIT) — Official Cloudflare Agents SDK (`Agent` Durable Objects + `AgentWorkflow`). Gives Albireo durable parallel fan-out (`Promise.all` over `step.do`), automatic per-branch retries, SQLite checkpoint state, and real-time WebSocket progress streaming to Workspace/Orbit UIs.

### 2. Multi-Model Ensembling & Council Patterns (Port to TypeScript Coordinator)
- **[`ScalingIntelligence/Archon`](https://github.com/ScalingIntelligence/Archon)** (Stanford Scaling Intelligence Lab) — **Inference-Time Architecture Search (ITAS)**. Decomposes multi-model fusion into modular JSON-configured blocks: `Generator` → `Critic` → `Ranker` → `Fuser` → `Verifier`. Use Archon offline to **empirically search** which exact layer topology (e.g., 1-layer vs 2-layer fusion, blind Chair vs non-blind Chair) maximizes accuracy per dollar on Albireo's benchmark suites before hardcoding it into the Worker.
- **[`karpathy/llm-council`](https://github.com/karpathy/llm-council)** — Clean reference implementation of the 3-stage OpenRouter council protocol: **Stage 1 (Blind First Opinions)** → **Stage 2 (Anonymized Peer Review & Ranking)** → **Stage 3 (Chairman Synthesis)**. Directly mirrors our Architecture B (`Apex 4` & `Apex 5`) and proves the anonymized peer-review UX.
- **[`yuchenlin/LLM-Blender`](https://github.com/yuchenlin/LLM-Blender)** — Separates **PairRanker** (pairwise comparison across candidates) from **GenFuser** (generative synthesis of top-K candidates). Crucial architectural lesson: never ask a single pass to both *rank* and *rewrite* without first isolating pairwise wins.
- **[`algorithmicsuperintelligence/optillm`](https://github.com/algorithmicsuperintelligence/optillm)** — OpenAI-compatible inference-time compute proxy implementing **Best-of-N, MoA, PlanSearch, MCTS, and self-consistency** behind a single model ID. Great reference for API compatibility (exposing multi-step compute behind `/v1/chat/completions`) and adaptive compute budgeting.

### 3. Routing, Verification & Prompt Compilation (Offline Optimization & Evals)
- **[`lm-sys/routellm`](https://github.com/lm-sys/routellm)** — Train a lightweight **difficulty / escalation gate** so Apex Fusion doesn't waste 4× frontier council compute on trivial prompts (adaptive `K_eff` gating: route easy turns to 1–2 workers, reserve full council + critique for high-uncertainty turns).
- **[`stanfordnlp/dspy`](https://github.com/stanfordnlp/dspy)** & **[`zou-group/textgrad`](https://github.com/zou-group/textgrad)** — Use **DSPy** (`MIPROv2`) offline to automatically optimize the **Critic** and **Chair Synthesizer** system prompts against held-out benchmarks so synthesis *actually* improves over the best raw candidate instead of introducing regressions.
- **[`UKGovernmentBEIS/inspect_ai`](https://github.com/UKGovernmentBEIS/inspect_ai)** & **[`promptfoo/promptfoo`](https://github.com/promptfoo/promptfoo)** — Production-grade evaluation harnesses. Use `inspect_ai` for sandboxed coding/agentic benchmarks (SWE-Bench Pro, multi-file repo tasks) with paired statistical significance against spend-matched solo leads, and `promptfoo` for CI regression checks on council prompts.
- **[`OpenAutoCoder/Agentless`](https://github.com/OpenAutoCoder/Agentless)** & **[`SWE-agent/SWE-agent`](https://github.com/SWE-agent/SWE-agent)** — Reference verification patterns for coding tasks: **Localization → Parallel Patch Generation → Regression + Reproduction Test Filtering → Majority/Verifier Selection**.

---

## 6. Recommended Build Sequence

1. **Update `worker/catalog.ts` & `worker/telemetry.ts`** with live OpenRouter pricing for `glm-5.4` ($1.40/$4.40), `muse-ember` ($0.10/$0.50), `muse-wonder` ($4/$20), `gemini-4-hydrogen` ($1.50/$7.50), `gemini-4-carbon` ($4/$20), `gpt-6.2-sol` ($2/$10), and `gpt-6.2-astra` ($8/$40).
2. **Prototype offline with `Archon` + `inspect_ai`** on 40 hard coding & research tasks: test **Apex 1 (`GLM-5.4 + 3× Ember`)**, **Apex 3 (`Opus 5.5 + 3× Sonnet 5.5`)**, and **Apex 4 (`Fable 5.2 + Neon/Sol/Sonnet`)** against their solo Leads *and* spend-matched repeated Lead runs.
3. **Ship the Cloudflare `AgentWorkflow` Coordinator** behind `albireo/apex-*` model IDs with:
   - Staggered prefix-cache warm-up for Arch A swarms,
   - Blind Stage 1 + anonymized Stage 2 + reversibility-guarded Stage 3 for Arch B councils,
   - Per-branch token/cost caps and full multi-branch telemetry logging to D1 (`usage_log`).
4. **Add Adaptive Difficulty Gating** (RouteLLM-style) so simple turns fast-path through Stage 1 consensus, keeping real-world blended spend ~25–35% below worst-case uncached caps while preserving full frontier quality on hard tasks.
