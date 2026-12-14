import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { estimateOrbitCostUsd, handleGateway } from "../gateway";
import { chargeOrbitUsage, sha256Hex } from "./db";
import { HetznerVmProvider } from "./providers";
import { handleOrbitApi, type OrbitEnv } from "./routes";
import { mockChatFrames, mockRpcResult, OrbitTunnelCore } from "./tunnel";

function makeD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  const prepare = (sql: string, args: unknown[]) => ({
    async first<T>() {
      return (sqlite.prepare(sql).get(...args as never[]) ?? null) as T | null;
    },
    async all<T>() {
      return { results: sqlite.prepare(sql).all(...args as never[]) as T[] };
    },
    async run() {
      return sqlite.prepare(sql).run(...args as never[]);
    },
  });
  return {
    prepare(sql: string) {
      return { ...prepare(sql, []), bind: (...args: unknown[]) => prepare(sql, args) };
    },
  } as unknown as D1Database;
}

function insertUser(db: D1Database, id = "u1") {
  return db.prepare(
    `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`,
  ).bind(id, "Test User", `${id}@example.com`, new Date().toISOString(), new Date().toISOString()).run();
}

function makeCtx() {
  const waits: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil(p: Promise<unknown>) { waits.push(p); } } as unknown as ExecutionContext,
    async flush() { await Promise.all(waits.splice(0)); },
  };
}

function orbitRequest(path: string, init: RequestInit = {}) {
  return new Request(`https://albireo.founder2app.workers.dev${path}`, init);
}

function orbitEnv(db: D1Database, extra: Partial<OrbitEnv> = {}): OrbitEnv {
  return {
    DB: db,
    BETTER_AUTH_URL: "https://albireo.founder2app.workers.dev",
    ORBIT_DEV_OPEN: "1",
    ...extra,
  };
}

const session = async () => ({ user: { id: "u1" } });

async function callOrbit(
  req: Request,
  env: OrbitEnv,
  getSession = session,
): Promise<{ res: Response; body: unknown; flush: () => Promise<void> }> {
  const { ctx, flush } = makeCtx();
  const res = await handleOrbitApi(req, env, ctx, new URL(req.url), getSession);
  const body = await res.json();
  return { res, body, flush };
}

async function createVm(env: OrbitEnv) {
  return callOrbit(orbitRequest("/api/orbit/vm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ harness: "hermes", region: "eu" }),
  }), env);
}

test("orbit VM REST lifecycle, validation, usage counters, and model catalog", async () => {
  const db = makeD1();
  await insertUser(db);
  const env = orbitEnv(db);

  const missing = await callOrbit(orbitRequest("/api/orbit/vm"), env);
  assert.equal(missing.res.status, 404);
  assert.deepEqual(missing.body, { error: "none" });

  const invalid = await callOrbit(orbitRequest("/api/orbit/vm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ harness: "bad", region: "eu" }),
  }), env);
  assert.equal(invalid.res.status, 400);
  assert.equal((invalid.body as { error: string }).error, "harness");

  const created = await createVm(env);
  assert.equal(created.res.status, 201);
  const vm = created.body as Record<string, unknown>;
  assert.equal(vm.status, "provisioning");
  assert.equal(vm.harness, "hermes");
  assert.equal(vm.region, "eu");
  assert.deepEqual(vm.specs, { vcpu: 2, ramGb: 4, diskGb: 40 });
  assert.equal(vm.connected, false);
  assert.equal(typeof vm.createdAt, "number");

  const keyRow = await db.prepare(`SELECT prefix, vmId, revokedAt FROM api_key WHERE vmId = ?`).bind(vm.id).first<Record<string, unknown>>();
  assert.ok(String(keyRow?.prefix).startsWith("alb_vm_"));
  assert.equal(keyRow?.vmId, vm.id);
  assert.equal(keyRow?.revokedAt, null);

  const duplicate = await createVm(env);
  assert.equal(duplicate.res.status, 409);

  const patched = await callOrbit(orbitRequest("/api/orbit/vm", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ harness: "openclaw" }),
  }), env);
  assert.equal(patched.res.status, 200);
  assert.equal((patched.body as { harness: string }).harness, "openclaw");

  const stopped = await callOrbit(orbitRequest("/api/orbit/vm/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "stop" }),
  }), env);
  assert.equal(stopped.res.status, 200);
  assert.deepEqual(stopped.body, { ok: true });
  const afterStop = await callOrbit(orbitRequest("/api/orbit/vm"), env);
  assert.equal((afterStop.body as { status: string }).status, "stopped");

  await callOrbit(orbitRequest("/api/orbit/vm/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "start" }),
  }), env);
  const afterStart = await callOrbit(orbitRequest("/api/orbit/vm"), env);
  assert.equal((afterStart.body as { status: string }).status, "running");

  const rotated = await callOrbit(orbitRequest("/api/orbit/vm/token", { method: "POST" }), env);
  assert.equal(rotated.res.status, 200);
  const agentToken = (rotated.body as { token: string }).token;
  assert.ok(agentToken.startsWith("orb_agent_"));

  const exa = await callOrbit(orbitRequest("/api/orbit/usage/exa", {
    method: "POST",
    headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
    body: JSON.stringify({ searches: 3, crawls: 2 }),
  }), env);
  assert.equal(exa.res.status, 200);

  const usage = await callOrbit(orbitRequest("/api/orbit/usage"), env);
  const u = usage.body as { mira: { unlimited: true; requests: number }; allowance: { limitUsd: number }; exa: { searches: number; crawls: number } };
  assert.equal(u.mira.unlimited, true);
  assert.equal(u.mira.requests, 0);
  assert.equal(u.allowance.limitUsd, 15);
  assert.equal(u.exa.searches, 3);
  assert.equal(u.exa.crawls, 2);

  const models = await callOrbit(orbitRequest("/api/orbit/models"), env);
  const list = (models.body as { models: { id: string; tier: string; included: boolean }[] }).models;
  assert.ok(list.some((m) => m.id === "albireo/mira" && m.tier === "mira" && m.included));
  assert.ok(list.some((m) => m.id === "albireo/vega" && m.tier === "higher"));

  const badOrigin = await callOrbit(orbitRequest("/api/orbit/vm/actions", {
    method: "POST",
    headers: { origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ action: "snapshot" }),
  }), env);
  assert.equal(badOrigin.res.status, 403);

  const deleted = await callOrbit(orbitRequest("/api/orbit/vm", { method: "DELETE" }), env);
  assert.equal(deleted.res.status, 200);
  assert.deepEqual(deleted.body, { ok: true });
  const gone = await callOrbit(orbitRequest("/api/orbit/vm"), env);
  assert.equal(gone.res.status, 404);
  const revoked = await db.prepare(`SELECT revokedAt FROM api_key WHERE vmId = ?`).bind(vm.id).first<{ revokedAt: string | null }>();
  assert.ok(revoked?.revokedAt);
});

test("orbit entitlement requires an active subscription unless ORBIT_DEV_OPEN=1", async () => {
  const db = makeD1();
  await insertUser(db);
  const env = orbitEnv(db, { ORBIT_DEV_OPEN: undefined });
  const denied = await callOrbit(orbitRequest("/api/orbit/usage"), env);
  assert.equal(denied.res.status, 403);
  assert.equal((denied.body as { error: string }).error, "not_entitled");

  const future = new Date(Date.now() + 86400_000).toISOString();
  await db.prepare(`INSERT INTO orbit_subscription (userId, status, currentPeriodEnd, creditsBalanceUsd) VALUES (?, 'active', ?, 0)`)
    .bind("u1", future).run();
  const allowed = await callOrbit(orbitRequest("/api/orbit/usage"), env);
  assert.equal(allowed.res.status, 200);
});

function agentSocket(att: object) {
  const socket = {
    sent: [] as string[],
    closed: [] as unknown[],
    state: att as unknown,
    serializeAttachment(v: unknown) { socket.state = v; },
    deserializeAttachment() { return socket.state; },
    send(v: string) { socket.sent.push(v); },
    close(code?: number, reason?: string) { socket.closed.push([code, reason]); },
  };
  return socket as unknown as WebSocket & { sent: string[]; closed: unknown[] };
}

test("OrbitTunnel forwards frames both ways and emits agent disconnect status", async () => {
  const db = makeD1();
  await insertUser(db);
  const t = new Date().toISOString();
  await db.prepare(
    `INSERT INTO orbit_vm (id, userId, status, harness, region, hostname, provider, providerRef, agentTokenHash, connectedAt, createdAt, updatedAt)
     VALUES ('vm1', 'u1', 'running', 'hermes', 'eu', 'orbit-eu-test.vm', 'mock', 'mock:vm1', NULL, ?, ?, ?)`,
  ).bind(t, t, t).run();
  const sockets: WebSocket[] = [];
  const ctx = { getWebSockets: () => sockets } as unknown as DurableObjectState;
  const tunnel = new OrbitTunnelCore(ctx, { DB: db });
  const browser = agentSocket({ role: "browser", vmId: "vm1", harness: "hermes", connectedAt: 1 });
  const agent = agentSocket({ role: "agent", vmId: "vm1", harness: "hermes", connectedAt: 2 });
  sockets.push(browser, agent);

  const rpc = JSON.stringify({ id: "r1", type: "rpc", method: "threads.list", params: {} });
  await tunnel.webSocketMessage(browser, rpc);
  assert.equal(agent.sent[0], rpc);

  const run = JSON.stringify({ type: "run.start", runId: "run1", threadId: "t1", model: "albireo/mira", startedAt: 1 });
  await tunnel.webSocketMessage(agent, run);
  assert.equal(browser.sent[0], run);

  await tunnel.webSocketClose(agent, 1000, "done");
  const status = JSON.parse(browser.sent[1]) as { type: string; connected: boolean; harness: string };
  assert.deepEqual(status, { type: "vm.status", connected: false, harness: "hermes" });
  const row = await db.prepare(`SELECT connectedAt FROM orbit_vm WHERE id = 'vm1'`).bind().first<{ connectedAt: string | null }>();
  assert.equal(row?.connectedAt, null);
});

test("OrbitTunnel mock agent answers rpc and chat.send in ORBIT_DEV_OPEN mode", async () => {
  const db = makeD1();
  const sockets: WebSocket[] = [];
  const ctx = { getWebSockets: () => sockets } as unknown as DurableObjectState;
  const tunnel = new OrbitTunnelCore(ctx, { DB: db, ORBIT_DEV_OPEN: "1" });
  const browser = agentSocket({ role: "browser", vmId: "vm1", harness: "openclaw", connectedAt: 1 });
  sockets.push(browser);

  await tunnel.webSocketMessage(browser, JSON.stringify({ id: "rpc1", type: "rpc", method: "harness.info", params: {} }));
  const rpc = JSON.parse(browser.sent[0]) as { id: string; ok: boolean; result: { harness: string } };
  assert.equal(rpc.id, "rpc1");
  assert.equal(rpc.ok, true);
  assert.equal(rpc.result.harness, "openclaw");

  await tunnel.webSocketMessage(browser, JSON.stringify({ type: "chat.send", text: "hello", model: "albireo/mira" }));
  const types = browser.sent.slice(1).map((raw) => (JSON.parse(raw) as { type: string }).type);
  assert.deepEqual(types, ["run.start", "run.event", "run.event", "run.event", "run.event", "run.event", "run.end"]);
  const end = JSON.parse(browser.sent[browser.sent.length - 1]) as { usage: { billedTo: string } };
  assert.equal(end.usage.billedTo, "mira");
});

test("mock protocol helpers emit contract-shaped events", () => {
  const rpc = mockRpcResult({ id: 7, type: "rpc", method: "settings.get", params: {} }, "fx");
  assert.equal(rpc.type, "rpc.result");
  assert.equal(rpc.ok, true);
  const threads = mockRpcResult({ id: 8, type: "rpc", method: "threads.list", params: {} }, "fx");
  assert.ok(Array.isArray(threads.result));
  const thread = mockRpcResult({ id: 9, type: "rpc", method: "threads.get", params: { threadId: "t1" } }, "fx");
  assert.deepEqual(thread.result, { messages: [] });
  const files = mockRpcResult({ id: 10, type: "rpc", method: "files.list", params: { path: "/workspace" } }, "fx");
  assert.ok(Array.isArray(files.result));
  const frames = mockChatFrames({ type: "chat.send", text: "research", model: "albireo/vega", tools: { search: true } }, "hermes");
  assert.equal(frames[0].type, "run.start");
  assert.ok(frames.some((f) => (f.event as { kind?: string } | undefined)?.kind === "search.results"));
  assert.equal(frames.at(-1)?.type, "run.end");
});

async function insertVmKey(db: D1Database, rawKey: string, pairUser = "u1") {
  const t = new Date().toISOString();
  await db.prepare(
    `INSERT INTO orbit_vm (id, userId, status, harness, region, hostname, provider, providerRef, agentTokenHash, connectedAt, createdAt, updatedAt)
     VALUES ('vm1', ?, 'running', 'hermes', 'eu', 'orbit-eu-test.vm', 'mock', 'mock:vm1', NULL, NULL, ?, ?)`,
  ).bind(pairUser, t, t).run();
  await db.prepare(
    `INSERT INTO api_key (id, userId, name, prefix, hash, createdAt, vmId) VALUES ('key1', ?, 'Orbit VM', ?, ?, ?, 'vm1')`,
  ).bind(pairUser, rawKey.slice(0, 12), await sha256Hex(rawKey), t).run();
}

function gatewayEnv(db: D1Database) {
  return {
    DB: db,
    ENCRYPTION_KEY: "",
    BETTER_AUTH_URL: "https://albireo.founder2app.workers.dev",
    OPENROUTER_API_KEY: "sk-or-platform-secret",
  };
}

function gatewayRequest(rawKey: string, model: string, maxTokens = 32) {
  return new Request("https://albireo.founder2app.workers.dev/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: "user", content: "hi" }] }),
  });
}

function stubUpstream(costUsd: number) {
  const calls: RequestInit[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    if (init) calls.push(init);
    return new Response(JSON.stringify({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: costUsd },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, restore() { globalThis.fetch = original; } };
}

test("VM-scoped mira gateway keys are counted and never charged", async () => {
  const db = makeD1();
  await insertUser(db);
  const rawKey = "alb_vm_mira_test_key";
  await insertVmKey(db, rawKey);
  const upstream = stubUpstream(2.5);
  try {
    const { ctx, flush } = makeCtx();
    const res = await handleGateway(gatewayRequest(rawKey, "albireo/mira"), gatewayEnv(db), ctx, new URL("https://albireo.founder2app.workers.dev/v1/chat/completions"));
    assert.equal(res.status, 200);
    await flush();
  } finally {
    upstream.restore();
  }
  const usage = await db.prepare(`SELECT miraRequests, allowanceUsedUsd FROM orbit_usage WHERE userId = 'u1'`).bind().first<{ miraRequests: number; allowanceUsedUsd: number }>();
  assert.equal(usage?.miraRequests, 1);
  assert.equal(usage?.allowanceUsedUsd, 0);
});

test("VM-scoped higher tiers draw the $15 allowance before credits", async () => {
  const db = makeD1();
  await insertUser(db);
  const rawKey = "alb_vm_vega_test_key";
  await insertVmKey(db, rawKey);
  const periodStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
  await db.prepare(`INSERT INTO orbit_usage (userId, periodStart, miraRequests, allowanceUsedUsd, exaSearches, exaCrawls) VALUES ('u1', ?, 0, 10, 0, 0)`)
    .bind(periodStart).run();
  await db.prepare(`INSERT INTO orbit_subscription (userId, status, currentPeriodEnd, creditsBalanceUsd) VALUES ('u1', 'active', NULL, 7)`).run();

  const upstream = stubUpstream(6);
  try {
    const { ctx, flush } = makeCtx();
    const res = await handleGateway(gatewayRequest(rawKey, "albireo/vega", 8), gatewayEnv(db), ctx, new URL("https://albireo.founder2app.workers.dev/v1/chat/completions"));
    assert.equal(res.status, 200);
    await flush();
  } finally {
    upstream.restore();
  }
  const usage = await db.prepare(`SELECT allowanceUsedUsd FROM orbit_usage WHERE userId = 'u1'`).bind().first<{ allowanceUsedUsd: number }>();
  const sub = await db.prepare(`SELECT creditsBalanceUsd FROM orbit_subscription WHERE userId = 'u1'`).bind().first<{ creditsBalanceUsd: number }>();
  assert.equal(Math.round((usage?.allowanceUsedUsd ?? 0) * 1000) / 1000, 15);
  assert.equal(Math.round((sub?.creditsBalanceUsd ?? 0) * 1000) / 1000, 6);
});

test("VM-scoped higher tiers fail cleanly when allowance and credits are exhausted", async () => {
  const db = makeD1();
  await insertUser(db);
  const rawKey = "alb_vm_exhausted_test_key";
  await insertVmKey(db, rawKey);
  const periodStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
  await db.prepare(`INSERT INTO orbit_usage (userId, periodStart, miraRequests, allowanceUsedUsd, exaSearches, exaCrawls) VALUES ('u1', ?, 0, 15, 0, 0)`)
    .bind(periodStart).run();
  await db.prepare(`INSERT INTO orbit_subscription (userId, status, currentPeriodEnd, creditsBalanceUsd) VALUES ('u1', 'active', NULL, 0)`).run();

  let fetched = false;
  const original = globalThis.fetch;
  globalThis.fetch = async () => { fetched = true; throw new Error("must not reach upstream"); };
  try {
    const { ctx } = makeCtx();
    const res = await handleGateway(gatewayRequest(rawKey, "albireo/vega"), gatewayEnv(db), ctx, new URL("https://albireo.founder2app.workers.dev/v1/chat/completions"));
    assert.equal(res.status, 402);
    const body = await res.json() as { error: { message: string; type: string } };
    assert.equal(body.error.message, "allowance exhausted");
    assert.equal(body.error.type, "insufficient_credits");
    assert.equal(fetched, false);
  } finally {
    globalThis.fetch = original;
  }
});

test("orbit cost estimate is positive and respects explicit output caps", () => {
  const decision = { pairId: "albireo/vega", role: "lead" as const, model: "anthropic/claude-sonnet-5.5", reason: "boundary_lead" as const, effort: "medium" as const };
  const small = estimateOrbitCostUsd({ messages: [{ role: "user", content: "hi" }], max_tokens: 8 }, decision);
  const large = estimateOrbitCostUsd({ messages: [{ role: "user", content: "hi" }], max_tokens: 800 }, decision);
  assert.ok(small > 0);
  assert.ok(large > small);
});


test("chargeOrbitUsage is concurrency-safe and never overdrives allowance or credits", async () => {
  const db = makeD1();
  await insertUser(db);
  await db.prepare(`INSERT INTO orbit_subscription (userId, status, currentPeriodEnd, creditsBalanceUsd) VALUES ('u1', 'active', NULL, 3)`).run();
  const charges = await Promise.all(Array.from({ length: 20 }, () => chargeOrbitUsage(db, "u1", 1)));
  const sum = (key: "allowanceUsd" | "creditsUsd" | "uncoveredUsd") => charges.reduce((acc, row) => acc + row[key], 0);
  assert.ok(Math.abs(sum("allowanceUsd") - 15) < 1e-8, `allowance total ${sum("allowanceUsd")}`);
  assert.ok(Math.abs(sum("creditsUsd") - 3) < 1e-8, `credits total ${sum("creditsUsd")}`);
  assert.ok(Math.abs(sum("uncoveredUsd") - 2) < 1e-8, `uncovered total ${sum("uncoveredUsd")}`);
  const usage = await db.prepare(`SELECT allowanceUsedUsd FROM orbit_usage WHERE userId = 'u1'`).bind().first<{ allowanceUsedUsd: number }>();
  const sub = await db.prepare(`SELECT creditsBalanceUsd FROM orbit_subscription WHERE userId = 'u1'`).bind().first<{ creditsBalanceUsd: number }>();
  assert.ok(Math.abs((usage?.allowanceUsedUsd ?? 0) - 15) < 1e-8);
  assert.ok((sub?.creditsBalanceUsd ?? -1) >= 0);
  assert.ok(Math.abs(sub?.creditsBalanceUsd ?? 0) < 1e-8);
  assert.equal(charges.some((row) => row.covered), true);
  assert.equal(charges.some((row) => !row.covered), true);
});

test("Power users are entitled to Orbit and receive the $30 higher-tier allowance", async () => {
  const db = makeD1();
  await insertUser(db);
  const t = new Date().toISOString();
  await db.prepare(`INSERT INTO user_plan (userId, plan, comped, grantedAt, updatedAt) VALUES ('u1', 'power', 0, ?, ?)`).bind(t, t).run();
  const env = orbitEnv(db, { ORBIT_DEV_OPEN: undefined });
  const usageRes = await callOrbit(orbitRequest("/api/orbit/usage"), env);
  assert.equal(usageRes.res.status, 200);
  assert.equal((usageRes.body as { allowance: { limitUsd: number } }).allowance.limitUsd, 30);
  const charged = await chargeOrbitUsage(db, "u1", 20);
  assert.equal(charged.allowanceUsd, 20);
  assert.equal(charged.covered, true);
});

test("POST replaces an errored VM and revokes its old key", async () => {
  const db = makeD1();
  await insertUser(db);
  const t = new Date().toISOString();
  await db.prepare(
    `INSERT INTO orbit_vm (id, userId, status, harness, region, hostname, provider, providerRef, agentTokenHash, connectedAt, createdAt, updatedAt)
     VALUES ('oldvm', 'u1', 'error', 'hermes', 'eu', 'old.vm', 'mock', 'mock:oldvm', NULL, NULL, ?, ?)`,
  ).bind(t, t).run();
  await db.prepare(`INSERT INTO api_key (id, userId, name, prefix, hash, createdAt, vmId) VALUES ('oldkey', 'u1', 'Orbit VM', 'alb_vm_old', 'hash', ?, 'oldvm')`).bind(t).run();
  const env = orbitEnv(db);
  const retried = await createVm(env);
  assert.equal(retried.res.status, 201);
  const replacement = retried.body as { id: string; status: string };
  assert.notEqual(replacement.id, "oldvm");
  const old = await db.prepare(`SELECT id FROM orbit_vm WHERE id = 'oldvm'`).bind().first();
  assert.equal(old, null);
  const oldKey = await db.prepare(`SELECT revokedAt FROM api_key WHERE id = 'oldkey'`).bind().first<{ revokedAt: string | null }>();
  assert.ok(oldKey?.revokedAt);
  const newKey = await db.prepare(`SELECT revokedAt FROM api_key WHERE vmId = ?`).bind(replacement.id).first<{ revokedAt: string | null }>();
  assert.equal(newKey?.revokedAt, null);
});

test("OrbitTunnel internal disconnect closes browser and agent sockets", async () => {
  const db = makeD1();
  await insertUser(db);
  const t = new Date().toISOString();
  await db.prepare(
    `INSERT INTO orbit_vm (id, userId, status, harness, region, hostname, provider, providerRef, agentTokenHash, connectedAt, createdAt, updatedAt)
     VALUES ('vm1', 'u1', 'running', 'hermes', 'eu', 'orbit-eu-test.vm', 'mock', 'mock:vm1', NULL, ?, ?, ?)`,
  ).bind(t, t, t).run();
  const sockets: WebSocket[] = [];
  const ctx = { getWebSockets: () => sockets } as unknown as DurableObjectState;
  const tunnel = new OrbitTunnelCore(ctx, { DB: db });
  const browser = agentSocket({ role: "browser", vmId: "vm1", harness: "hermes", connectedAt: 1 });
  const agent = agentSocket({ role: "agent", vmId: "vm1", harness: "hermes", connectedAt: 2 });
  sockets.push(browser, agent);
  const res = await tunnel.fetch(new Request("https://orbit-tunnel.internal/internal/disconnect", { method: "POST" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, disconnected: 2 });
  assert.equal(browser.closed.length, 1);
  assert.equal(agent.closed.length, 1);
  const row = await db.prepare(`SELECT connectedAt FROM orbit_vm WHERE id = 'vm1'`).bind().first<{ connectedAt: string | null }>();
  assert.equal(row?.connectedAt, null);
});

test("token rotation and VM deletion ask the tunnel object to disconnect live sockets", async () => {
  const db = makeD1();
  await insertUser(db);
  const calls: string[] = [];
  const stub = {
    async fetch(input: Request | URL | string) {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    },
  } as DurableObjectStub;
  const namespace = {
    idFromName(name: string) { return name; },
    get() { return stub; },
    getByName() { return stub; },
  } as unknown as DurableObjectNamespace;
  const env = orbitEnv(db, { ORBIT_TUNNEL: namespace });
  const created = await createVm(env);
  assert.equal(created.res.status, 201);
  const rotated = await callOrbit(orbitRequest("/api/orbit/vm/token", { method: "POST" }), env);
  assert.equal(rotated.res.status, 200);
  const deleted = await callOrbit(orbitRequest("/api/orbit/vm", { method: "DELETE" }), env);
  assert.equal(deleted.res.status, 200);
  assert.equal(calls.filter((url) => url.includes("/internal/disconnect")).length, 2);
});

test("Hetzner cloud-init writes the standard env file and blocks metadata for the orbit user", () => {
  const provider = new HetznerVmProvider({ HETZNER_API_TOKEN: "token" }) as unknown as {
    cloudInit(input: {
      vmId: string; userId: string; harness: "hermes"; region: "eu"; agentToken: string; gatewayKey: string; controlPlaneUrl: string;
    }): string;
  };
  const cloudInit = provider.cloudInit({
    vmId: "vm1",
    userId: "u1",
    harness: "hermes",
    region: "eu",
    agentToken: "agent",
    gatewayKey: "gateway",
    controlPlaneUrl: "https://control.example",
  });
  assert.ok(cloudInit.includes("path: /etc/orbit/orbitd.env"));
  assert.ok(cloudInit.includes("permissions: '0600'"));
  assert.ok(cloudInit.includes("ORBIT_STATE_DIR=/var/lib/orbitd"));
  assert.ok(cloudInit.includes("169.254.169.254"));
  assert.ok(!cloudInit.includes("path: /etc/orbitd.env"));
});
