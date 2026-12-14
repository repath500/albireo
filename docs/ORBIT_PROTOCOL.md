# Orbit protocol (v0): the contract every Orbit component builds against

Read `docs/ORBIT_PLAN.md` for the product. This file fixes the interfaces so the
frontend, the control plane (Cloudflare Worker) and `orbitd` (the in-VM daemon)
can be built in parallel. Change it only by agreement; note any change in your PR.

## Principles

- **Zero server chat.** The Worker never stores message content, memory files or
  third-party tool keys. It stores accounts, VM metadata, entitlements and usage
  counters only. Chat events are relayed, not persisted.
- **One event stream.** The chat UI renders only the events below, whatever
  harness (Hermes, OpenClaw, Goose, OpenCode, Pi, fx) runs on the VM. `orbitd`
  adapts each harness to these events.
- **Mock first.** Every component must work against a mock: the Worker has a
  `mock` VM provider and a mock relay; the UI has `?mock=1`.

## Components

```
browser (src/orbit-app.html)
   │  HTTPS  /api/orbit/*        (control plane, D1)
   │  WSS    /api/orbit/tunnel   (relay, Durable Object OrbitTunnel)
   ▼
Cloudflare Worker (worker/)
   │  WSS  /api/orbit/agent      (orbitd dials out with its VM token)
   ▼
orbitd on the user's VM (orbitd/)  →  harness  →  Fusion gateway (/v1) + Exa MCP
```

## Control-plane REST (session cookie auth, JSON)

| Method & path | Body | Returns |
|---|---|---|
| `GET /api/orbit/vm` | | `Vm` or `404 {error:"none"}` |
| `POST /api/orbit/vm` | `{harness, region}` | `201 Vm` (status `provisioning`) |
| `PATCH /api/orbit/vm` | `{harness?}` | `Vm` |
| `POST /api/orbit/vm/actions` | `{action:"restart"\|"stop"\|"start"\|"snapshot"\|"export"}` | `{ok:true}` |
| `DELETE /api/orbit/vm` | | `{ok:true}` (wipes VM) |
| `GET /api/orbit/usage` | | `Usage` |
| `GET /api/orbit/models` | | `{models: Model[]}` (from `worker/catalog.ts`) |
| `POST /api/orbit/vm/token` | | `{token}`: one-time VM agent token, shown once, stored hashed |

```ts
type Harness = "native" | "openclaw" | "hermes" | "goose" | "opencode" | "pi" | "fx";
type Region  = "eu" | "us";
type Vm = {
  id: string; status: "provisioning" | "running" | "stopped" | "error";
  harness: Harness; region: Region; hostname: string;   // e.g. orbit-eu-01.vm
  specs: { vcpu: 2; ramGb: 4; diskGb: 40 };
  connected: boolean;                                    // orbitd online
  createdAt: number;
};
type Usage = {
  period: { start: number; end: number };
  mira: { unlimited: true; requests: number };
  allowance: { limitUsd: number; usedUsd: number };          // higher Fusion tiers: $15 base, $30 with Power
  credits: { balanceUsd: number };
  exa: { searches: number; searchLimit: 1000; crawls: number; crawlLimit: 1000 };
};
type Model = { id: string; label: string; tier: "mira" | "higher" | "byok"; included: boolean };
```

Everything else (threads, crons, skills, channels, tool keys, settings) lives on
the VM and goes over the tunnel as RPC (below), never through REST.

`orbitd` also reports bundled Exa counters with `POST /api/orbit/usage/exa` using
the VM agent token (`Authorization: Bearer <vm token>`), not a browser session.
Body: `{searches?: number, crawls?: number}` (non-negative integer increments,
at least one nonzero). Returns `{ok:true}`.

## Tunnel (WebSocket, JSON frames)

Browser opens `wss://…/api/orbit/tunnel` (session cookie). `orbitd` opens
`wss://…/api/orbit/agent` with `Authorization: Bearer <vm token>`. The
Durable Object `OrbitTunnel` (one per VM) forwards frames both ways without
storing them. If `orbitd` is offline, it sends `{type:"vm.status", connected:false}`.

### Frames from browser → VM

```ts
{ id, type: "rpc", method: string, params: object }   // request, answered by rpc.result
{ type: "chat.send",   threadId?: string, text: string, model: string,
  attachments?: {name, mime, dataUrl}[], tools?: { search?: boolean; research?: boolean } }
{ type: "chat.stop",   runId: string }
```

RPC methods (all implemented by `orbitd`):
`threads.list`, `threads.get {threadId}` (returns stored events), `threads.delete`,
`threads.rename`, `crons.list`, `crons.upsert {id?, name, schedule, prompt, model, channel?}`,
`crons.delete`, `crons.run`, `skills.list`, `files.list {path}`, `files.read {path}`,
`secrets.list` (names + last4 only), `secrets.set {name, value}`, `secrets.delete`,
`channels.list`, `channels.connect {kind, config}`, `settings.get`,
`settings.set {defaultModel?, cronModel?, heartbeatMinutes?, persona?}`,
`harness.info` (`{harness, version, capabilities[]}`).

### RPC result shapes (v0.1, fixed by the chat UI in PR #2)

```ts
// List methods return a bare array (the UI reads result.length / result.sort).
// threads.list  → { id, title, createdAt, updatedAt, kind?: "cron", running: boolean }[]
// threads.get  → { messages: (
//     { role: "user", text, attachments?, at, via?: "cron" }
//   | { role: "assistant", runId, model, startedAt, events: RunEvent[], end?: { status, usage } }
//   )[] }
// crons.list    → { id, name, schedule, prompt, model, channel?, enabled, lastRun?: { at, status } }[]
// files.list    → { name, type: "dir" | "file", size, modTime, note?, path }[]
// secrets.list  → { name, last4, updatedAt }[]   // values are never returned
// channels.list → { kind, connected, account?, config? }[]   // one row per kind; config is redacted
// skills.list   → { name, path, description? }[]
// files.read    → { content: string }
```

`run.start` may also carry `via: "cron"` and `userText`, so a cron-started run
appears in its thread with the prompt that triggered it.

### Frames from VM → browser

```ts
{ id, type: "rpc.result", ok: boolean, result?: any, error?: string }
{ type: "vm.status", connected: boolean, harness, cpu?: number, ramMb?: number }
{ type: "run.start",  runId, threadId, model, startedAt, via?: "cron", userText?: string }
{ type: "run.event",  runId, event: RunEvent }
{ type: "run.end",    runId, status: "done" | "stopped" | "error", usage: RunUsage }
```

```ts
// Totals over every gateway call in the run. Fields after billedTo were added in v0.2 (telemetry);
// they are optional, so a v0.1 client ignores them and a v0.1 daemon may omit them.
type RunUsage = {
  inputTokens: number;          // total input, including cache reads and writes
  outputTokens: number;         // includes reasoning tokens
  costUsd: number;
  billedTo: "mira" | "allowance" | "credits" | "byok";
  cacheReadTokens?: number;     // input served from the provider's prompt cache
  cacheWriteTokens?: number;    // input written to the prompt cache
  reasoningTokens?: number;
  baselineModel?: string;       // single model the run is compared with, e.g. "anthropic/claude-sonnet-5.5"
  baselineUsd?: number;         // same tokens on baselineModel at list price, no cache discount
  savedUsd?: number;            // baselineUsd - costUsd; negative when the run cost more than the baseline
}
```

orbitd sums these from the gateway's `x-albireo-*` response headers (non-streaming) or the trailing
`: x-albireo-usage {json}` SSE comment (streaming); see `worker/telemetry.ts`.

```ts
type RunEvent =
  | { kind: "text.delta",      text: string }
  | { kind: "reasoning.delta", text: string }                       // collapsible "Thinking"
  | { kind: "step.start",  stepId, title: string, parentId?: string } // prompt-kit style Steps
  | { kind: "step.end",    stepId, status: "ok" | "error" }
  | { kind: "tool.call",   callId, stepId?, name: string, input: object }
  | { kind: "tool.result", callId, ok: boolean, output: object | string, ms: number }
  | { kind: "search.results", callId, query: string,
      results: { title, url, snippet?, favicon?, publishedAt? }[] }   // Exa / web search
  | { kind: "source",      url, title, index: number }               // citation [n]
  | { kind: "subagent.start", agentId, name: string, model: string, task: string }
  | { kind: "subagent.end",   agentId, status: "ok" | "error", summary?: string }
  | { kind: "file.write",  path: string, bytes: number }
  | { kind: "cron.created", cronId, schedule: string, name: string }
  | { kind: "error",       message: string };
```

Well-known tool names the UI should render specially: `web_search_exa`,
`crawling_exa`, `browser.navigate`, `browser.screenshot` (output has `imageDataUrl`),
`shell.exec` (`{cmd}` → `{stdout, stderr, code}`), `fs.write`, `fs.read`.

## Billing rules (Worker meters, `orbitd` reports)

- Model `mira` (and Constellation pairs that resolve to it) → `billedTo: "mira"`, never charged.
- Higher tiers draw the monthly allowance first ($15 base, $30 with Power), then credits, else the run fails
  with `error` "allowance exhausted" (no silent overage).
- BYOK/BYO-sub slots → `billedTo: "byok"`.
- The VM calls the Fusion gateway with a **VM-scoped key** (`alb_vm_…`) that
  only works from that VM; `mira` unlimited applies only to VM-scoped keys.
