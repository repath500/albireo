# Orbit page fact-check (December 2026)

Scope: the `#connect` config snippets and the competitor and harness claims on `src/orbit.html`.
Method: official docs read directly where they could be reached; third-party sources are named as such and
treated as weaker. "Verified" means the primary doc says it. Every change below is in `src/orbit.html` unless noted.

## 1. Config snippets (`#connect`)

### Hermes Agent: changed
- **Was:** `model.provider: custom`, `base_url`, `default`, and the key as `OPENAI_API_KEY=…` in `~/.hermes/.env`.
- **Finding:** `provider: custom`, `base_url` (with `/v1`) and `default` are right. The docs do **not** document
  `OPENAI_API_KEY` as the key source for a custom endpoint: `OPENAI_BASE_URL` is honoured only for the `openai-api`
  provider, and for custom endpoints the docs say to set `model.base_url` in `config.yaml`. The documented way to keep
  the key out of `config.yaml` is `${VAR}` substitution (unset variables stay as a literal placeholder and log a
  warning). A GitHub issue also reports `provider: custom` falling back to OpenRouter when old keys linger in `.env`.
- **Now:** `api_key: ${ALBIREO_KEY}` under `model:` and `ALBIREO_KEY=alb_…` in `~/.hermes/.env`; a comment points at
  `hermes model` → "Custom endpoint" as the guided alternative.
- **Sources:** [Hermes providers](https://hermesagent.com/docs/integrations/providers) (the `hermes-agent.nousresearch.com` URL redirects here),
  [Hermes configuration](https://hermesagent.com/docs/user-guide/configuration),
  [environment variables](https://hermesagent.com/docs/reference/environment-variables),
  [cli-config.yaml.example](https://raw.githubusercontent.com/NousResearch/hermes-agent/main/cli-config.yaml.example),
  [issue #12146](https://github.com/NousResearch/hermes-agent/issues/12146).
- **Not confirmed:** the docs' wording on `OPENAI_API_KEY` is internally inconsistent (one page ties it to
  `OPENAI_BASE_URL`), so we no longer rely on it. Re-test on a real install before launch.

### OpenClaw: changed (small)
- **Was:** `models.providers.albireo` with `baseUrl`, `apiKey: "${ALBIREO_KEY}"`, `api: "openai-completions"`,
  `models: [{id}]`, `agents.defaults.model.primary: "albireo/vega"`.
- **Finding:** Shape is correct. `api` defaults to `openai-completions` when `baseUrl` is set (explicit is fine),
  `${VAR}` substitution is the documented form, and `primary` takes `provider/model`. Every doc example gives model
  entries both `id` and `name`; the docs never mark `name` required, but we add it. `${ALBIREO_KEY}` only resolves if
  the variable exists in the gateway's environment, and the docs recommend merging with
  `openclaw config set models.providers.albireo '<json>' --strict-json --merge` rather than overwriting a file.
- **Now:** models carry `name`; a header comment says to export `ALBIREO_KEY` where the gateway runs.
- **Sources:** [custom providers](https://docs.openclaw.ai/gateway/config-tools/custom-providers.md),
  [provider examples](https://docs.openclaw.ai/gateway/config-tools/provider-examples.md).
- **Not confirmed:** the docs do not name `~/.openclaw/openclaw.json` as the file path in the pages read (it is the
  well-known default; kept). Behaviour when the variable is unset is undocumented.

### Goose: changed
- **Was:** `GOOSE_PROVIDER=openai`, `OPENAI_HOST` = bare host, `OPENAI_API_KEY`, `GOOSE_MODEL`, `goose session`.
- **Finding:** The variable names were right. Per the providers page, `OPENAI_HOST` is the endpoint root with no path
  and `OPENAI_BASE_PATH` (default `v1/chat/completions`) carries the path, so a host with `/v1` would 404. The docs show
  `goose session start`, not bare `goose session`. A key placed in Goose's `config.yaml` is ignored, so env vars it is.
- **Now:** adds an explicit `OPENAI_BASE_PATH="v1/chat/completions"`, reorders for readability, ends with
  `goose session start`, and a comment explains host vs path.
- **Sources:** [providers](https://goose-docs.ai/docs/getting-started/providers),
  [environment variables](https://goose-docs.ai/docs/guides/environment-variables),
  [config files](https://goose-docs.ai/docs/guides/config-files).

### OpenCode: changed
- **Was:** `provider.albireo` with `npm: @ai-sdk/openai-compatible`, `options.baseURL`, `options.apiKey: "{env:ALBIREO_KEY}"`,
  `models: {vega:{}, sky:{}}`, `model: "albireo/vega"`.
- **Finding:** This is the V1 format. OpenCode's current docs are V2 (`providers`, `package`, `settings.baseURL`,
  `settings.apiKey`, package `@opencode/ai/providers/openai-compatible`; `aisdk:@ai-sdk/openai-compatible` when migrating
  V1 `npm`). The migration page says the V1 format "remains supported" and V2 normalises it, provided each provider entry
  stays entirely in one format. `{env:VAR}` is documented. `model` is `"provider/model"`. Config lives in
  `opencode.json` (project) or `~/.config/opencode/opencode.json`.
- **Now:** keeps the V1 keys (works on both versions), adds `$schema`, `name` fields and the config path, and a comment
  noting V2's own form. We did not switch to the V2-native form because we could not verify which version
  `npm i -g opencode-ai` installs today.
- **Sources:** [providers](https://opencode.ai/docs/providers/), [config](https://opencode.ai/docs/config/),
  [models](https://opencode.ai/docs/models/), [migrate from V1](https://opencode.ai/docs/migrate-v1).

### "Any OpenAI client": changed (comment only)
- `OPENAI_BASE_URL` / `OPENAI_API_KEY` and `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` are the standard SDK and
  Claude Code variables; unchanged.
- **Was:** the comment named Pi and fx as examples of clients that read these variables.
- **Finding:** fx's README configures OpenAI-compatible endpoints through "custom model connections" (its own settings,
  no env variable documented), and we found nothing on Pi. So we dropped both from the env-var comment and added a note
  that they have their own provider settings.
- **Sources:** [fx README](https://raw.githubusercontent.com/vercel-labs/fx/main/README.md).

## 2. Harness claims

| Claim on the page | Verdict | Change | Source |
|---|---|---|---|
| fx is "~7 MiB", "microsecond cold start", "built for cron pipelines" | Size and cold start are not in the README. InfoQ reports a 6.3 MiB binary and a vendor-stated 10 µs cold start. The README mentions no cron or scheduler. | Removed the numbers; now "a single native Zig binary", "near-instant start", "shell scripting & ACP". Also dropped `7 MiB` / `0.4 ms` from the live demo copy in `site.js`. | [fx README](https://raw.githubusercontent.com/vercel-labs/fx/main/README.md), [InfoQ](https://infoq.com/news/2026/10/vercel-zig-fx-agent) |
| fx is a harness by Vercel Labs, written in Zig, `fx ask`, ACP | Verified: "one native binary written in Zig", `fx ask --json`, `fx acp`, Apache-2.0. | None, but the card now says **experimental**, which the README states ("Status: Experimental"). | README |
| fx has `@ai-sdk/harness-fx` | Not found in README; InfoQ says fx joined Vercel's AI SDK harness layer. | Not on the page (only in `docs/ORBIT_PLAN.md`); left. | InfoQ |
| Goose "Linux Foundation" | Verified: Block donated goose to the Linux Foundation's Agentic AI Foundation (AAIF), 9 Dec 2025; README says "part of the Agentic AI Foundation (AAIF) at the Linux Foundation"; Apache-2.0 badge. | Tag is now "Linux Foundation (AAIF)". "Rust" is not stated in the pages read (inferred from the Rust `oi-kit` mention); kept, it is widely known, but unverified here. | [LF press release](https://www.linuxfoundation.org/press/linux-foundation-announces-the-formation-of-the-agentic-ai-foundation), [TechCrunch](https://techcrunch.com/2025/12/09/openai-anthropic-and-block-join-new-linux-foundation-effort-to-standardize-the-ai-agent-era/), goose README |
| OpenCode "SQLite sessions", "Code Mode tool chaining", "multi-client shared server" | Plan and Build agents, sub-agents, MCP and `opencode serve` (headless HTTP server) are documented. SQLite is only in third-party write-ups (sources disagree on layout). "Code Mode" appears nowhere we could verify. | Removed SQLite and Code Mode; card now says Plan & Build agents, headless server mode (`opencode serve`), sub-agents & MCP. | [OpenCode agents](https://opencode.ai/docs/agents/), [server](https://opencode.ai/docs/server/), [CLI](https://opencode.ai/docs/cli/) |
| Pi "Mario Zechner's minimalist SDK" | Verified: Pi is Mario Zechner's minimal terminal coding agent with SDK/RPC modes, and OpenClaw is built on it. MIT is unconfirmed (not on the page). Pi reportedly ships **without MCP support**. | Wording now "coding agent and SDK (the loop OpenClaw is built on)". | [Armin Ronacher on Pi](https://lucumr.pocoo.org/2026/1/31/pi/), [eWeek](https://www.eweek.com/news/openclaw-pi-coding-agent-ai-tools-neuron/) |
| Hermes: MEMORY.md/USER.md, SQLite FTS5 session search, self-authored skills | Memory files and FTS5 session search are in the official memory docs; skills are reported by third parties. Subagents, MCP and cron were **not** verified. | No change to the card (claims are plausible and not contradicted); flagged below. | [Hermes memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory), [Better Stack guide](https://betterstack.com/community/guides/ai/hermes-agent/) |
| OpenClaw: SOUL.md/HEARTBEAT.md, multi-channel gateway, cron + heartbeats, sub-agents, skills | Verified from the docs map and community guides: workspace `SOUL.md`, `HEARTBEAT.md` (default every 30 min), gateway channels (WhatsApp, Telegram), cron jobs and sub-agents pages. Slack/Discord specifics not read. | None. | [OpenClaw docs map](https://docs.openclaw.ai/docs_map.md) |
| Hero lead listed five harnesses | The page has six. | Added OpenCode to the hero sentence. | n/a |

`docs/ORBIT_PLAN.md` was updated to match (fx row, Hermes/Goose/OpenCode addendum rows).

Open items (need a hands-on test or a source we could not reach):
- "Every harness mounts … Exa.ai MCP server": Pi reportedly has no MCP support, so Exa on Pi needs a different wiring.
- Hermes subagent/MCP/cron claims were not verified against official docs.

## 3. Competitor claims (Grok Bot, ChatGPT Dots)

xAI's own pages returned HTTP 403 to our fetcher, so every Grok Bot claim below rests on third-party coverage and
conflicts between sources. We softened rather than asserted.

| Row | Was | Evidence | Now |
|---|---|---|---|
| Grok Bot price | "$30/mo X Premium (shared weekly pool); $100–$200/mo Super / Ultra" | Sources agree it is bundled, from about $30/mo (X Premium or SuperGrok) with an unpublished weekly allowance. They disagree on higher tiers (about $100 for SuperGrok Plus to about $300 for Heavy; launch-era reports said $120/seat) and say prices changed often. The "$100–$200 Super/Ultra" band is not supported. | "Bundled into X / SuperGrok plans, from about $30/mo with a weekly usage cap; higher tiers cost more (check xAI for current prices)" |
| Grok Bot models | "Locked to Grok models only" | Not confirmed. | "Grok models" |
| Grok Bot runtime | "Closed proprietary multi-bot runtime" | "Closed" not confirmed; it is an xAI-managed always-on agent on a persistent cloud computer. | "xAI-managed runtime (no harness choice)" |
| Grok Bot data | "Stored on xAI servers" | Not confirmed (hosted service, residency undocumented). | "Hosted in xAI's cloud" |
| Grok Bot tools | "X & web search, managed browser, terminal" | Sources describe a persistent cloud computer with its own browser and app logins; X search not confirmed. | "Persistent cloud computer with its own browser and app logins" |
| Grok Bot walled garden | "Walled garden (no harness export)" | Not confirmed either way. | "Managed service (no harness or VM export)" |
| Dots price | "Limited promo quota on $20 Plus; $100–$200/mo Pro or $25–$125/seat Business" | OpenAI help centre: Plus is $20 and Dots limits were "temporarily raised" (no "promo" wording); Pro tiers are $100, $200 and **$500**; Dots are on Business Standard/Premium seats but **no per-seat prices** appear. "$25–$125/seat" is unsupported. | "Included with ChatGPT plans: Plus ($20) has daily limits, Pro starts at $100, plus Business and Enterprise seats" |
| Dots models | "Locked to OpenAI models only" | Dots "run on OpenAI's family of frontier models"; exclusivity not stated. | "OpenAI models" |
| Dots runtime | "Closed proprietary Dot runtime" | Not addressed by OpenAI's pages. | "OpenAI-managed runtime (no harness choice)" |
| Dots tools | "Hosted browser, Dotmail, curated app connectors" | Verified: its own cloud computer and cloud browser; Dotmail (`alex@dotmail.com`) on Pro and Business, "coming soon" to Plus; "curated" not stated. | "Own cloud computer and browser, Dotmail address (Pro / Business), app connectors" |
| Dots channels | "ChatGPT app, Dotmail, Slack / M365 / Google" | Verified: ChatGPT on web, mobile and desktop; Slack and Microsoft Teams. Generic M365 and Google connectors for Dots not confirmed. | "ChatGPT web, mobile and desktop, Dotmail, Slack and Microsoft Teams" |
| Dots walled garden | "Walled garden (no root VM or export)" | Not addressed. | "Managed service (no root access or VM export)" |
| Intro line | "…then locked them inside single-lab walled gardens" | Opinionated, not factual. | "each tied to one lab's models and runtime" |

Sources: [ChatGPT Dots](https://chatgpt.com/features/dots),
[Getting started with your dot](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot),
[Dots privacy FAQ](https://help.openai.com/en/articles/20001529-dots-privacy-security-and-safety-faqs),
[Dots email](https://help.openai.com/en/articles/20001732-set-up-and-use-your-dots-email),
[ChatGPT Pro tiers](https://help.openai.com/en/articles/9793128-about-chatgpt-pro-tiers);
Grok Bot (third party only): [Lindy](https://www.lindy.ai/blog/grok-bot), [Atomic Bot](https://atomicbot.ai/blog/what-is-grok-bot),
[Sandbase](https://blog.sandbase.ai/grok-bot-ai-agent-teammate-2026/), [Agentic Index](https://agenticindex.io/vendors/grok-bot).

Before launch someone should open xAI's pricing page in a browser and confirm the Grok Bot row.

## 4. Unbuilt-promise copy

| Where | Was | Now |
|---|---|---|
| `#connect` Option 2 card | "Move to Orbit later: we import `~/.hermes` or `~/.openclaw` into `/workspace`" | "**Coming soon:** import your `~/.hermes` or `~/.openclaw` into `/workspace` when you move to Orbit" |
| FAQ "I already run Hermes or OpenClaw. Do I need Orbit?" | no mention | Added: "**Coming soon:** a one-step import that copies your `~/.hermes` or `~/.openclaw` into the VM's `/workspace`… Until it ships, a new VM starts empty." |

No prices changed. `docs/ORBIT_PLAN.md` already marks `orbit import` as "to build".
