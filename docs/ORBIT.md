# Albireo Orbit — what was built and how it fits together

Orbit is a **$30/month hosted 24/7 general agent** (standalone; **$20/month**
with a Go plan, **$10/month** with Max, and **included in Power**, the $150/month
plan, where the VM is 3x (6 vCPU, 12 GB, 80 GB) and the higher-tier allowance is
2x, +$30). Marketing pricing only so far: the worker does not yet meter or bill
these tiers, see "Pricing tiers" below. Each user gets a
dedicated VM running the open harness they pick (OpenClaw, Hermes, Goose,
OpenCode, Pi, fx, or Orbit's built-in `native` agent). AI comes from Albireo
Fusion: **unlimited `mira`** plus **$15/month** on higher tiers, BYOK and
BYO-subscription. Exa.ai search and Chromium are included. **Chats, memory and
tool keys live only on the user's VM**; Albireo's servers hold accounts, VM
metadata and usage counters.

There's a second, cheaper path, **Albireo Key**: people who already run Hermes,
OpenClaw and so on on their own machine paste an Albireo API key into that
harness. Usage comes out of their existing plan, Free included.

| Doc | What's in it |
|---|---|
| [`ORBIT_PLAN.md`](ORBIT_PLAN.md) | Product plan: harness research, positioning vs Grok Bot / ChatGPT Dots, pricing and unit economics, roadmap |
| [`ORBIT_PROTOCOL.md`](ORBIT_PROTOCOL.md) | **The contract**: control-plane REST, tunnel frames, RunEvents, RPC result shapes (v0.1), billing rules |
| [`ORBIT_CHAT_UI.md`](ORBIT_CHAT_UI.md) | Chat UI patterns adopted, transport and mock VM |
| [`ORBIT_FACTCHECK.md`](ORBIT_FACTCHECK.md) | Sources for every landing-page claim and config snippet |
| [`../orbitd/HARNESSES.md`](../orbitd/HARNESSES.md) | How each harness maps to RunEvents, and known gaps |
| [`../migrations/README.md`](../migrations/README.md) | D1 migration ledger: what's applied remotely, numbering rules |

## Architecture

```
browser ── orbit-app.html (chat)   orbit-setup.html (1-step wizard)   usage.html (telemetry)
   │  HTTPS /api/orbit/*  /api/usage/*            WSS /api/orbit/tunnel
   ▼
Cloudflare Worker "albireo" (worker/)
   ├─ orbit/routes.ts     VM lifecycle, entitlement, usage, models, token rotation
   ├─ orbit/providers.ts  VmProvider: mock (default) | hetzner
   ├─ orbit/tunnel*.ts    Durable Object OrbitTunnel: relays frames, stores none
   ├─ gateway.ts          Fusion gateway; VM-scoped keys metered (mira free → $15 → credits → 402)
   ├─ telemetry.ts        per-call cost, cache, single-model baseline, savings
   └─ usage-api.ts        /api/usage/summary, /api/usage/calls, /api/ops/telemetry (admin)
   ▲  WSS /api/orbit/agent (Bearer VM token, hashed at rest)
   │
orbitd on the user's VM (orbitd/, Go)
   ├─ RPC: threads, crons, skills, files (/workspace only), secrets vault, channels, settings
   ├─ SQLite store: threads + full event logs (chats live only here)
   ├─ cron engine + heartbeat
   └─ harnesses: native (Fusion + Exa + shell + fs + sub-agents) and CLI adapters
```

## Components and where they live

| Area | Files | Status |
|---|---|---|
| Landing page | `src/orbit.html`, Orbit blocks in `site.css` / `site.js`, `img/orbit-station.jpg`, logos in `assets/lobe/` | QA'd at 1440/1024/375px; fact-checked |
| Albireo Key section | `src/orbit.html#connect` (Hermes, OpenClaw, Goose, OpenCode, generic snippets) | Snippets checked against official docs |
| Setup wizard | `src/orbit-setup.html`, `orbit-setup.js`, `orbit-setup.css` | Tested in `?mock=1` only; falls back to the `orbit` waitlist |
| Chat app | `src/orbit-app.html`, `orbit-app.js`, `orbit-app.css` | Tested in `?mock=1` at desktop/375px, dark/light |
| Control plane | `worker/orbit/*`, `migrations/0008_orbit.sql` | Unit-tested (mock provider, relay, metering) |
| VM daemon | `orbitd/` (Go), `infra/orbit-vm/` image sketch | `go test`, `go vet`, Linux cross-compile pass |
| Telemetry | `worker/telemetry.ts`, `worker/usage-api.ts`, `src/usage.html`, `usage.js`, `migrations/0009_telemetry.sql` | Unit + SQL tests; usage page checked with `?demo` data |

Also merged alongside Orbit (work from parallel sessions): paid-plan gateway gate
(`migrations/0006_user_plans.sql`), the live coding workspace (`worker/workspace.ts`,
`workspace-app.js`, `src/app.html`, `migrations/0007_workspace.sql`), the brand page,
tier/user logos and the home-page "Used by" carousel.

## Telemetry in one paragraph

Every gateway call now logs input (total, cache read, cache write, uncached),
output and reasoning tokens, the cost split by part, and what the same tokens
would have cost on a **single baseline model** (default: the pair's Lead at list
price, no cache discount; override per pair with `TELEMETRY_BASELINES`). Savings
are split into routing and caching, and can be negative; the usage page shows
losses in red. Responses carry `x-albireo-*` cost headers; streams append one
`: x-albireo-usage {…}` SSE comment (opt out with `x-albireo-usage-trailer: 0`).
`/api/ops/telemetry` (admin only) shows per-pair Sidekick share, cost vs Lead
list price, money-losing pairs, margin, cache hit rate and p50/p95 latency.

## Configuration

| Variable | Where | Purpose |
|---|---|---|
| `ORBIT_PROVIDER` | text binding (`mock` today) | `mock` or `hetzner` |
| `HETZNER_API_TOKEN`, `HETZNER_SERVER_TYPE`, `HETZNER_IMAGE`, `HETZNER_LOCATION_EU/US`, `HETZNER_SSH_KEY_IDS` | secrets / text | Real VM provisioning (see PR #3) |
| `ORBIT_DEV_OPEN` | local only | `1` skips the subscription check and enables the relay's mock agent. **Never set in production.** |
| `ORBIT_STATE_DIR` | VM / systemd | orbitd SQLite, vault and vault-key state. Defaults to `/var/lib/orbitd` outside `--dev`; development keeps `<workspace>/.orbit`. |
| `ADMIN_USER_IDS` | secret/text | Preferred gate for `/api/ops/*` |
| `ADMIN_EMAILS` | secret/text | Also gates `/api/ops/*`, but only for **verified** emails |
| `TELEMETRY_BASELINES` | text (JSON `{pairId: modelId}`) | Per-pair single-model baseline |
| `EUR_USD` | text | Converts published EUR rates for the ops margin estimate (default 1.16) |
| `ALBIREO_CONTACT_EMAIL` | build env | Replaces the placeholder contact address |

`orbitd` reads `ORBIT_CONTROL_URL`, `ORBIT_VM_TOKEN`, `ALBIREO_BASE_URL`,
`ALBIREO_VM_KEY`; run `orbitd --dev --listen :8787 --fake-llm` to test with no
Worker or keys.

## Running and testing locally

```sh
npm ci
npm run typecheck          # tsc --noEmit
npm test                   # gateway, telemetry, usage-api and orbit suites
(cd orbitd && go test ./... && go vet ./...)
python3 build.py && python3 -m http.server -d public 8000
# then open /orbit-app.html?mock=1, /orbit-setup.html?mock=1, /usage.html?demo
```

## Deploying (manual; pushing to main deploys nothing)

1. From a **clean copy of main**: `npm ci && python3 build.py`.
2. Check what's applied: `SELECT name FROM d1_migrations` on `albireo-db`
   (see the ledger). As of 2026-12-09, 0001–0007 are applied; **0008_orbit and
   0009_telemetry are not**. Apply them in order. The gateway's key lookup joins
   `orbit_vm`, so **0008 must be applied before the new Worker serves traffic**.
3. Set `ADMIN_USER_IDS`; leave `ORBIT_PROVIDER=mock` until Hetzner is configured.
4. `cf deploy`.

## Open items before launch

- Run the chat app, Worker and `orbitd` together end to end (each was only checked separately).
- Configure and test the Hetzner provider and the VM image; nothing real has been provisioned.
- Verify Grok Bot pricing on xAI's site (their pages block automated fetchers).
- Add list prices for GPT-6.2 Astra/Sol, GPT-6.1 Terra, Gemini 4 Hydrogen, Gemini 3.5 Flash-Lite, Meta Muse, GLM 5.3 Flash, MiniMax M3.1 Flash and Tencent Hy4 in `worker/telemetry.ts` (their pairs show no savings today).
- Unverified: telemetry uses 0.05× cache-read pricing for Opus/Sonnet 5.5 and 0.025× for Fable 5.x; confirm against Anthropic's pricing page.
- Historic Anthropic-format rows under-count input (they stored only uncached input before 0009).
- The `~/.hermes` / `~/.openclaw` import into `/workspace` is marked "coming soon" and isn't built.
- Harness adapters fall back to plain text where a harness has no structured output; see `orbitd/HARNESSES.md`.
- Replace the placeholder contact email; the `workers.dev` URL is hardcoded in the Albireo Key snippets.

## Pricing tiers (marketing, 10 Dec 2026)

The site now advertises these; the control plane and gateway still implement the
single $30 / $15 shape and need work before billing opens.

| | Orbit alone | with Go ($35) | with Max ($75) | Power ($150) |
|---|---|---|---|---|
| Orbit price | $30 | $20 | $10 | included |
| VM | 2 vCPU, 4 GB, 40 GB | same | same | 6 vCPU, 12 GB, 80 GB |
| Higher-tier allowance | +$15 | +$15 | +$15 | +$30 |
| Exa searches / month | 1,000 | 1,000 | 1,000 | unlimited |
| Images / month | pay as you go | | | 200 Nano Banana 3 + 500 Flux 3.1 |

Plan usage: Go $100, Max $275, Power $600 (Power also: higher `mira` rate limits
and a faster VM for Workspace sessions). To do: `power`, `orbit-go`, `orbit-max`
are accepted by `/api/waitlist` already; add them to `PAID_PLANS` in `worker/gateway.ts`,
plan-aware VM sizing in `worker/orbit/`, the $30 allowance, image metering and the
Orbit add-on discount.

Plans were renamed on 10 Dec 2026: Pro is **Go**, Ultra is **Max**, Zenith is **Power** (internal plan IDs
remain `pro`/`ultra`; `power`, `orbit-go`, `orbit-max` are new). Power also gets unlimited Exa searches,
beta access and the Power-only `antares` pair (Fable 5.2 + Gemini 4 Carbon, $4/$20 per 1M for Carbon;
published at €5.00 / €25.00). `antares` is marketing-only: it is not in `worker/catalog.ts` and nothing gates it yet.
