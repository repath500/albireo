# Albireo Orbit — Product, Harness & Architecture Plan

> **Status:** Deep architecture & go-to-market plan (December 2026)  
> **Working title:** *Albireo Agent Connect* → **Recommended name: `Albireo Orbit`**  
> **Price:** **$30/month** (standalone subscription, independent of Albireo Pro/Ultra)  
> **One-liner:** Your own 24/7 dedicated cloud VM running the open-source agent harness of your choice—powered by Albireo Fusion, your own keys, or your own subscriptions.

---

## 1. Naming Recommendation: Why `Albireo Orbit`

Albireo already ships `albireo-connect` (the local Go CLI tunnel for bridging personal Claude/ChatGPT plans). Calling the hosted 24/7 VM product *"Albireo Agent Connect"* creates two problems: it collides with `albireo-connect`, and "Connect" sounds like a thin plugin rather than a dedicated always-on cloud computer.

| Candidate | Fit with Albireo | Positioning Strength | Verdict |
|---|---|---|---|
| **Albireo Orbit** | Celestial/astronomical (pairs naturally with *mira → sirius*, *Constellations*, *sky*) | Conveys 24/7 continuous motion, cron schedules, background heartbeats, and an isolated sovereign station | **Recommended** |
| Albireo Keep | Architectural, not celestial | Strong privacy connotation ("your own vault"), weaker on 24/7 automation | Runner-up |
| Albireo Pulsar | Celestial | Evokes cron/heartbeats, but feels narrow and slightly jargon-heavy | Pass |
| Albireo Station | Space-themed | Good VM metaphor, slightly heavier in nav/copy than Orbit | Pass |
| Albireo Agent Connect | Collides with `albireo-connect` | Undersells dedicated VM + bundled tools + unlimited `mira` | Avoid |

**Positioning contrast:**
- OpenAI gives you **Dots** (closed, tiny, inside ChatGPT's walled garden).
- xAI gives you **Grok Bot** (closed, locked to Grok models inside X).
- Albireo gives you **Orbit** — a sovereign 24/7 VM in the sky running **OpenClaw, Hermes, `fx`, Goose, OpenCode, or Pi**, with your files, your chat history, your models, and your tools.

---

## 2. Deep Research: 2026 General Agent Harnesses

An **agent harness** is the runtime shell wrapped around an LLM—its tool loop, memory architecture, scheduling engine, sub-agent spawner, channel adapters, and permission model. In 2026, users have strong opinions about *which* harness fits their workflow, and no single closed harness wins every use case.

### 2.1 Harness Landscape Comparison

| Harness | Maintainer / License | Core Philosophy | Memory & State | Autonomy & Scheduling | Multi-Channel & UI | Sub-Agents & MCP | Ideal Orbit User |
|---|---|---|---|---|---|---|---|
| **OpenClaw** | OpenClaw Community (Open Source) | Multi-channel proactive personal operator ("the Gateway") | Workspace markdown (`SOUL.md`, `AGENTS.md`, `HEARTBEAT.md`), transcripts | **Dual-mode:** Rigid Cron (`cron/jobs.json`) + adaptive cognitive **Heartbeats** (silent if nothing needs action) | Native Gateway for Telegram, WhatsApp, Slack, Discord, iMessage, Email + WebSocket Web UI | Main, Isolated, and spawned Sub-agent sessions + modular `skills/` (`SKILL.md`) + MCP | Everyday life/work operator living in chat apps + 24/7 proactive monitoring |
| **Hermes Agent** | Nous Research (MIT) | Self-improving, persistent-memory general assistant | Structured `MEMORY.md`, `USER.md`, **SQLite FTS5** full-text session search + self-authored `SKILL.md` loop | Natural-language & cron background tasks | CLI/TUI, Web/Desktop, Telegram, Discord, Slack, WhatsApp, Email | Concurrent child sub-agents reporting summaries back to main thread + native **MCP** | Researchers, operators, and power users who want an agent that learns workflows over time |
| **`fx`** | Vercel Labs (Open Source, Zig) | Minimal, Unix-native harness (single small native binary; vendor-stated ~6 MiB and near-instant start; experimental) | Lightweight scrollback/session files, JSON scripting (`fx ask`) | Systemd timers / cron + scriptable pipelines | CLI, JSON/pipe output, **ACP** (Agent Client Protocol), `libfx` / WASM | Embeddable sub-invocations, MCP & AI SDK (`@ai-sdk/harness-fx`) | Developers & automation builders wanting blazing-fast, low-RAM cron pipelines and Unix ergonomics |
| **Goose** | Linux Foundation / Block (Apache 2.0, Rust) | Portable single-binary, MCP-first extensible automation | Local session store & declarative recipes | Recipe-driven scheduled runs | CLI, Desktop, Web bridge | First-class **MCP** extension ecosystem + sub-agent recipes | Users plugging in dozens of third-party MCP tools (Notion, Linear, GitHub, Postgres, Slack) |
| **OpenCode** | OpenCode (Open Source) | Multi-client engineering & workspace powerhouse | SQLite session store, shared daemon server | Server-managed background tasks | Terminal, Web, IDE clients via shared HTTP/WS server | Plan/Build modes, Code Mode tool chaining, sub-agents, MCP | Developers whose 24/7 general agent also ships code and manages repos |
| **Pi (`pi`)** | Mario Zechner (MIT) | Minimal, hackable foundational agent SDK | Clean file/SDK state | Custom triggers / cron | Minimal CLI + embeddable SDK | Composable agent loop (used as building block inside OpenClaw and custom agents) | Tinkerers building custom harnesses from scratch on their Orbit VM |

### 2.2 Why "Choose Your Harness" Is a Moat
1. **Zero lock-in:** Users who already maintain `SOUL.md` / `MEMORY.md` / `SKILL.md` repos can import them on day one and export them anytime.
2. **Switch without losing state:** All harnesses mount the same persistent `/workspace` volume (`/workspace/files`, `/workspace/memory`, `/workspace/skills`, `/workspace/secrets`), so switching from OpenClaw to Hermes—or running OpenClaw for personal chat alongside `fx` for cron jobs on the same VM—works seamlessly.
3. **1-step simplicity + full depth:** 90% of users pick a curated preset (*"OpenClaw — Always-On Assistant"*, *"Hermes — Self-Improving Researcher"*, *"fx — Fast Automation & Cron"*, *"Goose — MCP Powerhouse"*) and click **Launch**. The 10% power users SSH in, edit dotfiles, install packages, or run a custom Docker/binary harness.

---

## 3. Competitive Analysis: Orbit vs. Grok Bot vs. ChatGPT Dots

| Dimension | **Albireo Orbit ($30/mo)** | **Grok Bot (xAI)** | **ChatGPT Dots (OpenAI)** |
|---|---|---|---|
| **Entry Price** | **$30/mo** standalone | $30/mo (X Premium, tight shared weekly pool); **$100–$200/mo** (Super/Ultra) for heavy use | Limited promo quota on $20/mo Plus; **$100–$200/mo** Pro or $25–$125/seat Business |
| **AI Models** | **Any model:** Unlimited `mira` Fusion + **$15/mo** across `altair`/`vega`/`deneb`/`rigel`/`sirius` + 13 Constellations + `sky` + **BYOK** + **BYO-Sub** | Grok models only (single vendor) | OpenAI models only (GPT-6 Astra / Terra / Sol) |
| **Harness Choice** | **OpenClaw, Hermes, `fx`, Goose, OpenCode, Pi**, or custom | Proprietary closed multi-bot harness | Proprietary closed Dot harness |
| **Dedicated VM Control** | **Dedicated 24/7 Linux VM** with full filesystem, terminal, persistent Chromium, cron, and optional SSH | Managed shared-box VM (no root/harness swap, no custom packages) | Managed cloud computer (strict sandbox, no root/SSH, no custom runtime) |
| **Where Chat & Memory Live** | **100% on your dedicated VM** (not stored in Albireo's central database) | Stored on xAI servers | Stored on OpenAI servers |
| **Bring Your Own Keys / Subs** | **Yes:** API keys (0% markup) + Claude/ChatGPT/Gemini plans via `albireo-connect` | No | No |
| **Web Search & Tools** | **Exa.ai neural search**, web crawl, headless browser, sub-agents, unlimited MCP servers, BYO tool keys | X + web search, browser, UI automation | Hosted browser, Dotmail (`@dotmail.com`), curated app connectors |
| **Messaging Channels** | Clean Albireo Web/Mobile Chat + Telegram, Slack, Discord, WhatsApp, Email | Grok web/app | ChatGPT app + Dotmail + Slack/M365/Google |
| **Portability** | Snapshot, export `/workspace`, or move your harness to your own box anytime | Walled garden | Walled garden |

### Key Positioning Angles
1. **At $30/mo, Orbit gives you what Grok Super ($100) and ChatGPT Pro ($100–$200) gate behind triple-digit plans**—and never traps you inside one AI lab.
2. **Fusion economics inside an always-on agent:** Cron jobs, heartbeats, web scraping, and sub-agents burn massive token volumes. Running them on raw frontier models blows through quotas in days. Orbit runs routine loops on **unlimited `mira`** (MiniMax M4 + Inkling-2-Mini) and escalates only hard reasoning/synthesis to your **$15/mo higher-tier allowance** (where `vega`/`deneb`/`rigel` stretch 2.5×–3× farther than single-model list rates).
3. **True data sovereignty:** ChatGPT Dots and Grok Bot keep your memories, transcripts, and credentials in multi-tenant vendor clouds. Orbit puts *everything*—chats, memory, files, cookies, and API keys—inside **your dedicated VM**.

---

## 4. Architecture: Zero-Server-Chat Dedicated VM

### 4.1 Core Privacy Principle: "No Chat on Our Servers"
Albireo's control plane **never stores your conversations, memory files, tool outputs, uploaded files, or third-party API keys**.

```
┌──────────────────────────────────────────────────────────────────────────┐
│  User's Browser / Mobile PWA  (Clean Albireo Orbit Chat UI)              │
│  + Optional Channels: Telegram · Slack · Discord · WhatsApp · Email      │
└───────────────────────────────┬──────────────────────────────────────────┘
                                │ Direct TLS / WebSocket via per-VM Edge Tunnel
                                │ (Control plane only mints short-lived JWT;
                                │  zero chat payload logged or stored centrally)
                                ▼
┌──────────────────────────────────────────────────────────────────────────┐
│  USER'S DEDICATED 24/7 VM  (Isolated Kernel · 2 vCPU · 4 GB RAM · 40 GB) │
│                                                                          │
│  ┌─────────────────────┐  ┌────────────────────────────────────────────┐ │
│  │  Orbit Shim Daemon  │  │  User's Chosen Harness (1-Click or Custom) │ │
│  │  (Go, ~15 MB RAM)   │◄►│  OpenClaw │ Hermes │ fx │ Goose │ OpenCode │ │
│  │  - Unified WS Chat  │  │  - SOUL.md / MEMORY.md / SKILL.md          │ │
│  │  - Cron & Heartbeat │  │  - SQLite FTS5 Session Store               │ │
│  │  - Sub-agent Pool   │  │  - Cron Scheduler & Heartbeat Daemon       │ │
│  │  - Local Vault      │  │  - Persistent Headless Chromium            │ │
│  └──────────┬──────────┘  └──────────────────────┬─────────────────────┘ │
│             │                                    │                       │
│             │ Encrypted Local Volume (/workspace)│                       │
│             │ • Chats & Transcripts              │ Local MCP & Tool Hub  │
│             │ • User Files & Browser Profile     │ • Exa.ai (pre-wired)  │
│             │ • User's 3rd-Party API Keys        │ • Web Fetch / Crawl   │
│             │ • albireo-connect OAuth Tokens     │ • Shell / Python / JS │
│             └────────────────────────────────────┴───────────────────────┘
└───────────────────────────────┬──────────────────────┬───────────────────┘
                                │                      │
     Scoped VM Token (mira +    │                      │ Direct egress (user's
     $15 pool + Exa proxy)      ▼                      │ own BYOK / MCP / APIs)
┌──────────────────────────────────────────┐           ▼
│  Albireo Fusion Gateway + Tool Proxy     │   External APIs & User Services
│  • Unlimited `mira` (fair-use guarded)   │   (Linear, Notion, Gmail, GitHub,
│  • $15/mo higher-tier Fusion credits     │    Anthropic/OpenAI BYOK, etc.)
│  • Managed Exa.ai Search & Crawl proxy   │
└──────────────────────────────────────────┘
```

### 4.2 The Orbit Shim (`orbitd`) — One Clean UI Across Every Harness
The biggest UX risk of supporting 6 open-source harnesses is fragmented, ugly, or inconsistent interfaces. We solve this with **`orbitd`**, a lightweight Go supervisor (~15 MB RAM) pre-installed inside every Orbit VM:

1. **Unified Chat Protocol (WS + SSE):** Translates the clean Albireo Orbit web/mobile chat UI into each harness's native protocol (OpenClaw Gateway WS, Hermes server/daemon, `fx` ACP/CLI stream, OpenCode HTTP/WS server, Goose daemon). Users get **one clean, fast, familiar chat interface** regardless of which harness they pick—while still being able to open a harness's native UI or SSH terminal at any time.
2. **Unified Cron & Heartbeat Inspector:** Reads and writes `~/.openclaw/cron/jobs.json`, Hermes schedules, or `systemd` timers from one clean calendar/timeline tab in the Orbit UI, showing run history, token cost per run, and silent heartbeat skips.
3. **Sub-Agent Activity Drawer:** Visualizes spawned child agents in real time (which model pair they used, which Exa searches or shell commands they ran, and whether they ran on included `mira` or the $15 allowance).
4. **Local Encrypted Secrets Vault (`age` / LUKS-backed):** When a user pastes a Stripe, GitHub, Notion, Linear, or Anthropic BYOK key in the Orbit UI, it posts **directly over the VM tunnel** to `orbitd` and is encrypted on the VM's own disk—never touching Albireo's control-plane database.
5. **Pre-Wired `albireo-connect` Inside the VM:** Users can link their personal Claude Max, ChatGPT Plus/Pro, or Gemini subscriptions via OAuth device flow inside their VM, using their own subscriptions first and failing over seamlessly to Orbit's unlimited `mira` or $15 allowance.

### 4.3 Dedicated VM Infrastructure & Isolation
- **Compute Spec per User ($30/mo base):**
  - **2 vCPU**, **4 GB RAM**, **40 GB encrypted NVMe persistent disk**, dedicated IPv6 + outbound IPv4, pre-installed Docker/Podman-optional rootless tools, Python 3.12, Node 22, uv, Git, Playwright + persistent Chromium profile.
  - **Hardware virtualization boundary:** Full KVM or Firecracker microVM per user (dedicated guest kernel—never shared Docker containers), protecting host nodes and neighboring users from arbitrary shell execution or prompt-injection blast radius.
- **Infrastructure Strategy (2 Phases):**
  - **Phase 1 (Launch, 0–500 VMs):** Provision dedicated Hetzner Cloud CX23/CAX21 VMs via API (`cloud-init` golden image with `orbitd`, pre-baked harness images, Chromium, and Cloudflare Tunnel / WireGuard ingress). Provisioning time: **~25–40 seconds**. Predictable cost: **~$5.00–$6.00/VM/mo**.
  - **Phase 2 (Scale, 500+ VMs):** Dedicated bare-metal Hetzner AX102/AX162 hypervisor nodes running **Firecracker / Cloud Hypervisor** microVMs with ZFS/LVM thin snapshots and instant template cloning. Provisioning time drops to **<5 seconds**; VM COGS drops to **~$4.00–$4.80/VM/mo** with instant daily encrypted snapshots to Cloudflare R2.
- **Region Choice:** EU (Falkenstein/Helsinki) or US (Ashburn/Hillsboro) selectable at launch for latency and data residency.

### 4.4 Bundled Premium Tools (Included in $30/mo)
Every Orbit VM ships with a pre-authenticated **`albireo-tools` MCP server** injected automatically into whichever harness the user picks:

| Tool | Powered By | Included Monthly Allowance | Overflow Billing |
|---|---|---|---|
| **Neural Web Search** (`web_search_exa`, `web_search_advanced_exa`) | **Exa.ai** | **1,000 searches/mo** included | Billed from credits at cost + 10% |
| **Deep Web Crawl & Markdown Extraction** (`crawling_exa`) | **Exa.ai Contents** | **1,000 pages/mo** included | Billed from credits |
| **Code & Docs Search** (`get_code_context_exa`) | **Exa.ai Code** | Included in search pool | Billed from credits |
| **Persistent Cloud Browser** | Local headless Chromium + Playwright MCP on the user's VM | **Unlimited** (runs on your VM) | Free (uses VM CPU/RAM) |
| **Sandboxed Terminal & Filesystem** | Native VM shell & `/workspace` | **Unlimited** | Free |
| **Dedicated Agent Inbox (Optional)** | `youragent@orbit.albireo.sh` inbound webhook → directly into VM | Included | Free |
| **1-Click MCP Directory** | GitHub, Linear, Notion, Slack, Google Workspace, Postgres, Stripe, etc. | Unlimited connections | User supplies own API key/OAuth |

---

## 5. Pricing, Usage Model & Unit Economics

### 5.1 What's Included for $30/month
1. **1 Dedicated 24/7 Cloud VM** (2 vCPU · 4 GB RAM · 40 GB encrypted NVMe · persistent Chromium · EU or US region)
2. **Unlimited `mira` Fusion Usage** (MiniMax M4 Lead + Inkling-2-Mini Sidekick) — ideal for always-on heartbeats, cron jobs, web research, summarization, and background sub-agents
3. **+$15/month Usage Allowance on All Other Tiers** — spend freely across `altair`, `vega`, `deneb`, `rigel`, `sirius`, all 13 single-lab Constellations, and custom `sky` pairs. Because Fusion saves 37–65% vs. single frontier models, **$15 of Fusion credits delivers ~$35–$42 of equivalent single-model frontier intelligence**
4. **BYOK (0% Markup) & BYO-Subscription** — connect OpenRouter/Anthropic/OpenAI/Google keys or bridge Claude/ChatGPT subscriptions directly from your VM
5. **Premium Tools Bundled** — 1,000 Exa.ai neural searches + 1,000 Exa full-page extractions/mo, persistent browser, cron/heartbeat engine, sub-agent orchestration, and clean web/mobile chat UI

### 5.2 Unit Economics & Margin Model ($30/mo)

| Cost Component | Light User | Median Active User | Heavy Power User | Notes & Guardrails |
|---|---|---|---|---|
| **Gross Revenue** | $30.00 | $30.00 | $30.00 | Standalone monthly subscription |
| Stripe Fee (2.9% + $0.30) | −$1.17 | −$1.17 | −$1.17 | Net revenue: **$28.83** |
| Dedicated 24/7 VM + Snapshots | −$5.25 | −$5.50 | −$6.00 | Hetzner CX/CAX → Firecracker bare metal |
| Unlimited `mira` (wholesale COGS) | −$0.90 | −$2.80 | −$5.50 | Cached multi-turn loops; fair-use RPM + VM-bound token |
| +$15 Higher-Tier Allowance (wholesale) | −$4.50 (33% used) | −$9.45 (70% used) | −$13.50 (100% used) | Wholesale = ~90% of list rate (10% Albireo margin) |
| Bundled Exa.ai + Search Pool | −$0.40 | −$1.40 | −$3.20 | 1,000 search soft cap; overflow draws from credits |
| **Total COGS** | **$11.05** | **$19.15** | **$28.20** | |
| **Gross Profit / Margin** | **+$17.78 (62%)** | **+$9.68 (34%)** | **+$0.63 (2%)** | Healthy blended margin (~35–42% across cohorts) |

### 5.3 Abuse Prevention & Fair-Use Guardrails (Critical for "Unlimited `mira`")
To keep "Unlimited `mira`" sustainable without frustrating legitimate users:
1. **VM-Bound Scoped Credentials:** The unlimited `mira` token is issued exclusively to the user's Orbit VM over private ingress and cannot be extracted to power external public SaaS APIs or resold endpoints.
2. **Human + Personal Cron Concurrency Limits:** Up to **15 requests/min** and **3 concurrent sub-agents** on included `mira` (instant burst allowed; sustained robotic hammering throttles gracefully rather than hard-blocking).
3. **Smart Heartbeat Efficiency:** Default heartbeat templates run a cheap deterministic pre-check (diff inbox/RSS/webhook locally on the VM) before invoking the LLM, cutting idle token burn by ~80%.
4. **Prompt Cache Pinning:** Inherited from Albireo's Fusion gateway—keeps `mira`'s prompt cache warm across long multi-turn runs, reducing wholesale input cost by up to 85%.
5. **Upsell Expansion Paths (ARPU Growth):**
   - **Prepaid Credit Packs** ($5–$250) automatically pick up seamlessly once the $15/mo higher-tier pool is used.
   - **VM Compute Upgrades:** +$15/mo for 4 vCPU / 8 GB RAM / 80 GB NVMe (for heavy local code builds, Playwright fleets, or multiple harnesses).
   - **Additional Orbit VMs:** +$25/mo per extra VM (e.g., separate personal & work VMs).

---

## 6. 1-Step Onboarding Flow

1. **Choose Harness Preset:** User picks *OpenClaw*, *Hermes*, *`fx`*, *Goose*, *OpenCode*, or *Pi* (with clear 1-line descriptions and "Switch anytime" reassurance).
2. **Choose Region & Default Pair:** EU or US VM; default `mira` (unlimited) for background/cron + `vega` (from $15 pool) for complex chat & Lead reviews.
3. **Click "Launch My VM":**
   - Control plane provisions dedicated VM from pre-baked golden image (~25s).
   - `orbitd` boots, registers encrypted edge tunnel, mounts `/workspace`, wires `albireo-tools` (Exa.ai + Chromium), and starts the selected harness.
   - User lands directly in the clean **Orbit Chat UI** with 3 starter templates (*Morning Briefing Cron*, *Deep Web Research via Exa*, *Connect Telegram / Slack*).
4. **Optional Day-2 Power Moves:**
   - Paste own API keys (OpenAI, Anthropic, GitHub, Notion, Linear) directly into VM vault.
   - Run `albireo-connect link claude` / `codex` inside VM settings to bridge personal subscriptions.
   - Edit `SOUL.md`, `MEMORY.md`, `HEARTBEAT.md`, or open Web Terminal / SSH.

---

## 7. Engineering Implementation Roadmap

### Phase 1 — Core Runtime & Provisioner (Weeks 1–3)
- Build `orbitd` (Go daemon): WebSocket chat bridge, harness lifecycle manager (OpenClaw + Hermes + `fx` first), cron/heartbeat reader, encrypted local secrets vault, and outbound WireGuard/Cloudflare Tunnel client.
- Build **Orbit Control Plane API** (in Albireo Worker / Go backend): Stripe $30/mo subscription entitlement, VM provisioning orchestrator (Hetzner Cloud API + `cloud-init`), scoped VM token minting (`mira` unlimited tier + $15 monthly pool + Exa proxy key).
- Build **`albireo-tools` MCP server**: Pre-wired Exa.ai search/crawl/code-context proxy with per-VM quota tracking + Playwright Chromium MCP.

### Phase 2 — Clean Chat UI & Harness Presets (Weeks 4–5)
- Ship the **Orbit Web App** (clean chat thread, live sub-agent tree, cron/heartbeat schedule tab, file browser for `/workspace`, 1-click MCP & channel connectors, live cost meter showing `$0.00 (mira unlimited)` vs `$15.00 pool remaining`).
- Add one-click preset installers for **Goose**, **OpenCode**, and **Pi**, plus `SOUL.md` / `MEMORY.md` / `SKILL.md` inline editor.
- Integrate `albireo-connect` device-flow OAuth inside the VM settings panel.

### Phase 3 — Scale & Hardening (Weeks 6–8)
- Migrate to Firecracker / Cloud Hypervisor on bare-metal nodes for <5s VM launches and lower COGS.
- Add automated daily encrypted R2 volume snapshots + 1-click VM export/migration tarball (so users genuinely own their agent).
- Launch **Orbit Fleet** (multi-VM + 8 GB RAM upgrade) and community harness/skill templates.

---

## Addendum: Option 2, "Albireo Key" (bring your own harness)

For users who already run Hermes, OpenClaw, Goose, OpenCode, Pi or `fx` on their own hardware (Mac mini, VPS, homelab), Orbit doesn't have to mean a new VM. They create an Albireo API key (`alb_…`) and register Albireo as a custom OpenAI-compatible provider in the harness they already use:

| Harness | Where it goes |
|---|---|
| Hermes Agent | `~/.hermes/config.yaml` → `model.provider: custom`, `base_url: …/v1`, `api_key: ${ALBIREO_KEY}`; the key itself in `~/.hermes/.env` |
| OpenClaw | `~/.openclaw/openclaw.json` → `models.providers.albireo { baseUrl, apiKey, api: "openai-completions" }`, primary `albireo/vega` |
| Goose | `GOOSE_PROVIDER=openai`, `OPENAI_HOST` (bare host, no `/v1`), `OPENAI_BASE_PATH=v1/chat/completions`, `OPENAI_API_KEY`, `GOOSE_MODEL` |
| OpenCode | `opencode.json` provider via `@ai-sdk/openai-compatible` (V1 keys, still read by V2; V2-native form uses `providers` / `package` / `settings`) |
| Anything else | `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` + key, model = pair ID |

- **Pricing:** no new SKU. Usage draws from the user's existing plan (Free `albireo/free`, credits, Pro, Ultra).
- **What stays VM-only:** unlimited `mira`, the +$15 allowance, bundled Exa.ai and Chromium, the clean chat UI and the managed cron engine. That split keeps unlimited `mira` safe from abuse, since it's scoped to a VM-bound token.
- **Upgrade path (to build):** `orbit import` copies `~/.hermes` or `~/.openclaw` into the VM's `/workspace`, so memory, skills and crons carry over.
- **Funnel role:** Key users are the cheapest acquisition channel into Orbit. They already trust the models, and the VM pitch is "stop babysitting your box".
