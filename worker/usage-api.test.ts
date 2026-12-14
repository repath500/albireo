// Runs the usage APIs' SQL and the gateway's usage_log writes against a real SQLite database built from
// migrations/ (node:sqlite behind a minimal D1 shim). Run via esbuild + node --test, like gateway.test.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { handleGateway } from "./gateway";
import { computeTelemetry } from "./telemetry";
import { isAdmin, meAccountQueries, opsTelemetry, usageCalls, usageSummary } from "./usage-api";

/* ---------- D1 shim over node:sqlite ---------- */
function d1(sqlite: DatabaseSync): D1Database {
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    async all() { return { results: sqlite.prepare(sql).all(...(args as never[])), success: true }; },
    async first() { return sqlite.prepare(sql).get(...(args as never[])) ?? null; },
    async run() { return sqlite.prepare(sql).run(...(args as never[])); },
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: { all(): Promise<unknown> }[]) => Promise.all(list.map((s) => s.all())),
  } as unknown as D1Database;
}

// Applies every committed migration in order, exactly as D1 would. The gateway's key lookup joins
// user_plan (0006) and orbit_vm (0008); 0009_telemetry itself only alters usage_log.
function freshDb() {
  const sqlite = new DatabaseSync(":memory:");
  // Resolved from the repo root (npm run test:worker), since the bundled test runs from a scratch dir.
  const dir = new URL("migrations/", `file://${process.cwd()}/`);
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) {
    sqlite.exec(readFileSync(new URL(f, dir), "utf8"));
  }
  for (const u of ["u1", "u2"]) {
    sqlite.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, '2026-01-01', '2026-01-01')`)
      .run(u, u, `${u}@albireo.test`);
  }
  return { sqlite, db: d1(sqlite) };
}

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

function insertCall(
  sqlite: DatabaseSync,
  o: { id: string; userId?: string; pair: string; role: string; model: string; at: string; tin: number; tout: number;
    cached?: number; write?: number; upstreamCost?: number | null; fallback?: string | null; ttft?: number; latency?: number; status?: number },
) {
  const t = computeTelemetry({
    model: o.model, pairId: o.pair, promptTokens: o.tin, completionTokens: o.tout,
    cachedTokens: o.cached, cacheWriteTokens: o.write, upstreamCostUsd: o.upstreamCost ?? null,
  });
  sqlite.prepare(
    `INSERT INTO usage_log (id, userId, keyId, pair, role, model, reason, promptTokens, completionTokens, cachedTokens,
       reasoningTokens, ttftMs, status, costUsd, latencyMs, fallback, createdAt, cacheWriteTokens, uncachedInputTokens,
       inputUsd, outputUsd, cacheReadUsd, cacheWriteUsd, baselineModel, baselineUsd, cacheSavedUsd, routeSavedUsd, savedUsd)
     VALUES (?, ?, NULL, ?, ?, ?, 'test', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    o.id, o.userId ?? "u1", o.pair, o.role, o.model, t.inputTokens, t.outputTokens, t.cacheReadTokens,
    o.ttft ?? 500, o.status ?? 200, t.costUsd, o.latency ?? 2000, o.fallback ?? null, o.at,
    t.cacheWriteTokens, t.uncachedInputTokens, t.inputUsd, t.outputUsd, t.cacheReadUsd, t.cacheWriteUsd,
    t.baselineModel, t.baselineUsd, t.cacheSavedUsd, t.routeSavedUsd, t.savedUsd,
  );
  return t;
}

function seed(sqlite: DatabaseSync) {
  // Vega: one cached Lead call + two Sidekick calls (saves money).
  insertCall(sqlite, { id: "a1", pair: "albireo/vega", role: "lead", model: "anthropic/claude-sonnet-5.5", at: ago(2), tin: 40_000, tout: 800, cached: 36_000, ttft: 900, latency: 4000 });
  insertCall(sqlite, { id: "a2", pair: "albireo/vega", role: "sidekick", model: "qwen/qwen4-35b-a3b", at: ago(3), tin: 30_000, tout: 2000, ttft: 300, latency: 2500 });
  insertCall(sqlite, { id: "a3", pair: "albireo/vega", role: "sidekick", model: "qwen/qwen4-35b-a3b", at: ago(50), tin: 20_000, tout: 1000, fallback: "attempt:sidekick_timeout", status: 504, ttft: 15000, latency: 15000 });
  // Deneb: all Lead, cache writes only, so it costs MORE than the Lead list price.
  insertCall(sqlite, { id: "b1", pair: "albireo/deneb", role: "lead", model: "google/gemini-4-neon", at: ago(1), tin: 10_000, tout: 500, write: 10_000 });
  insertCall(sqlite, { id: "b2", pair: "albireo/rigel", role: "lead", model: "anthropic/claude-opus-5.5", at: ago(1), tin: 10_000, tout: 500, upstreamCost: 0.2 });
  // Another user and an old row (outside 7d) must not leak in.
  insertCall(sqlite, { id: "z1", userId: "u2", pair: "albireo/vega", role: "lead", model: "anthropic/claude-sonnet-5.5", at: ago(1), tin: 999_999, tout: 1 });
  insertCall(sqlite, { id: "z2", pair: "albireo/vega", role: "lead", model: "anthropic/claude-sonnet-5.5", at: ago(24 * 40), tin: 999_999, tout: 1 });
}

test("usage summary: totals, cache hit rate, sidekick share, per-pair savings incl. negative", async () => {
  const { sqlite, db } = freshDb();
  seed(sqlite);
  const s = await usageSummary(db, "u1", "7d", NOW);
  assert.equal(s.range, "7d");
  assert.equal(s.totals.calls, 4);
  assert.equal(s.totals.tokensIn, 90_000);
  assert.equal(s.totals.cacheReadTokens, 36_000);
  assert.equal(s.totals.cacheWriteTokens, 10_000);
  assert.ok(Math.abs((s.totals.cacheHitRate ?? 0) - 36_000 / 90_000) < 1e-9);
  assert.equal(s.totals.sidekickCalls, 1);
  assert.ok(Math.abs((s.totals.sidekickTokenShare ?? 0) - 32_000 / (90_000 + 3800)) < 1e-9);
  assert.equal(s.totals.fallbackCalls, 0);
  assert.equal(s.totals.pricedCalls, 4);

  const vega = s.pairs.find((p) => p.pair === "albireo/vega")!;
  assert.equal(vega.calls, 2);
  assert.equal(vega.baselineModel, "anthropic/claude-sonnet-5.5");
  assert.equal(vega.baselineLabel, "Sonnet 5.5");
  assert.ok((vega.savedUsd ?? 0) > 0);
  const deneb = s.pairs.find((p) => p.pair === "albireo/deneb")!;
  assert.ok((deneb.savedUsd ?? 0) === 0, "gemini writes are 1x, so deneb breaks even exactly");
  const rigel = s.pairs.find((p) => p.pair === "albireo/rigel")!;
  assert.ok((rigel.savedUsd ?? 0) < 0, "rigel paid upstream $0.20 > Opus list price: must show a loss");
  assert.ok((rigel.savedPct ?? 0) < 0);

  const qwen = s.models.find((m) => m.model === "qwen/qwen4-35b-a3b")!;
  assert.equal(qwen.role, "sidekick");
  assert.equal(qwen.calls, 1);
  assert.equal(s.daily.length, 8); // 7 days back plus today, zero-filled
  assert.equal(s.daily.reduce((a, d) => a + d.calls, 0), 4);

  const day = await usageSummary(db, "u1", "24h", NOW);
  assert.equal(day.totals.calls, 4);
  const bad = await usageSummary(db, "u1", "999y", NOW);
  assert.equal(bad.range, "7d");
});

test("usage calls: keyset pagination, user isolation, all fields", async () => {
  const { sqlite, db } = freshDb();
  seed(sqlite);
  type Page = { calls: Array<Record<string, unknown>>; nextCursor: string | null };
  const p1 = await usageCalls(db, "u1", null, "2") as Page;
  assert.equal(p1.calls.length, 2);
  assert.ok(p1.nextCursor);
  const p2 = await usageCalls(db, "u1", p1.nextCursor, "2") as Page;
  const p3 = await usageCalls(db, "u1", p2.nextCursor, "2") as Page;
  const ids = [...p1.calls, ...p2.calls, ...p3.calls].map((c) => c.id);
  assert.equal(new Set(ids).size, 5);
  assert.ok(!ids.includes("z1"));
  assert.equal(p3.nextCursor, null);
  const first = p1.calls[0];
  for (const k of ["tokensIn", "tokensOut", "cacheReadTokens", "cacheWriteTokens", "costUsd", "baselineUsd", "savedUsd", "routeSavedUsd", "cacheSavedUsd", "baselineModel", "ttftMs", "latencyMs"]) {
    assert.ok(k in first, `missing ${k}`);
  }
});

test("usage calls rejects fractional and non-numeric limits as invalid input", async () => {
  const { db } = freshDb();
  for (const bad of ["1.5", "0.5", "abc", "-2"]) {
    const out = await usageCalls(db, "u1", null, bad);
    assert.ok("error" in out, bad);
  }
  const ok = await usageCalls(db, "u1", null, "2");
  assert.ok(!("error" in ok));
});


test("me account overview uses one eight-statement batch and excludes fallback attempts", async () => {
  const { sqlite, db } = freshDb();
  seed(sqlite);
  const queries = meAccountQueries(db, "u1");
  assert.equal(queries.length, 8);
  const results = await db.batch(queries);
  assert.equal(results.length, 8);
  const stats = (results[6].results as Array<Record<string, unknown>>)[0];
  assert.equal(stats.total, 5); // a3 is an attempt row; z2 is old but still a customer row for /api/me
  assert.equal(stats.sidekickCalls, 1);
  assert.equal(stats.leadCalls, 4);
  assert.equal((results[7].results as unknown[]).length, 5);
});

test("api key creation count check and insert are one atomic SQL statement", () => {
  const { sqlite } = freshDb();
  const insertSql = `INSERT INTO api_key (id, userId, name, prefix, hash, createdAt)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM api_key WHERE userId = ? AND revokedAt IS NULL) < 10`;
  for (let i = 0; i < 10; i++) {
    const out = sqlite.prepare(insertSql).run(`k${i}`, "u1", "t", `p${i}`, `h${i}`, "2026-01-01", "u1");
    assert.equal(out.changes, 1);
  }
  assert.equal(sqlite.prepare(insertSql).run("k10", "u1", "t", "p10", "h10", "2026-01-01", "u1").changes, 0);
  sqlite.prepare(`UPDATE api_key SET revokedAt = '2026-01-02' WHERE id = 'k0'`).run();
  assert.equal(sqlite.prepare(insertSql).run("k10", "u1", "t", "p10", "h10", "2026-01-01", "u1").changes, 1);
});

test("ops telemetry: per-pair margin, loses-vs-baseline flag, percentiles, fallbacks, admin gate", async () => {
  const { sqlite, db } = freshDb();
  seed(sqlite);
  const o = await opsTelemetry(db, "7d", "1", NOW);
  const vega = o.pairs.find((p) => p.pair === "albireo/vega")!;
  assert.equal(vega.users, 2);
  assert.equal(vega.calls, 3);
  assert.ok(vega.chargedUsd !== null && vega.marginUsd !== null);
  assert.equal(vega.fallbacks[0].reason, "sidekick_timeout");
  assert.equal(vega.ttftMs.n, 3); // the 504 is excluded from timings
  assert.equal(vega.ttftSidekickMs.p50, 300);
  const rigel = o.pairs.find((p) => p.pair === "albireo/rigel")!;
  assert.equal(rigel.losesVsBaseline, true);
  assert.equal(isAdmin({ email: "Ops@Albireo.dev", emailVerified: true }, "ops@albireo.dev, x@y.z"), true);
  assert.equal(isAdmin({ email: "Ops@Albireo.dev", emailVerified: false }, "ops@albireo.dev"), false);
  assert.equal(isAdmin({ email: "someone@else.dev", emailVerified: true }, "ops@albireo.dev"), false);
  assert.equal(isAdmin({ email: "ops@albireo.dev", emailVerified: true }, undefined), false);
  assert.equal(isAdmin({ id: "u_123", email: "x@y.z", emailVerified: false }, undefined, "u_123"), true);
  assert.equal(isAdmin(null, "ops@albireo.dev", "u_123"), false);
});

/* ---------- gateway: headers, SSE trailer, usage_log row ---------- */

async function gatewayEnv() {
  const { sqlite, db } = freshDb();
  const raw = "alb_test_key";
  const hash = createHash("sha256").update(raw).digest("hex");
  sqlite.prepare(`INSERT INTO api_key (id, userId, name, prefix, hash, createdAt) VALUES ('k1','u1','t','alb_test','${hash}','2026-01-01')`).run();
  const env = { DB: db, ENCRYPTION_KEY: "", BETTER_AUTH_URL: "https://albireo.test", OPENROUTER_API_KEY: "sk-or-x", ALLOW_PLATFORM_KEY_PAID: "1" };
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext;
  return { sqlite, env, ctx, waits, raw };
}

test("gateway non-streaming: telemetry headers and usage_log columns", async () => {
  const { sqlite, env, ctx, waits, raw } = await gatewayEnv();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({
      id: "gen-x", provider: "Anthropic",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "hello" } }],
      usage: { prompt_tokens: 12_000, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 10_000, cache_write_tokens: 1000 } },
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    const url = new URL("https://albireo.test/v1/chat/completions");
    const res = await handleGateway(new Request(url, {
      method: "POST", headers: { authorization: `Bearer ${raw}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "albireo/vega", messages: [{ role: "user", content: "Design the auth migration plan" }] }),
    }), env, ctx, url);
    await Promise.all(waits);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-albireo-tokens-in"), "12000");
    assert.equal(res.headers.get("x-albireo-tokens-out"), "300");
    assert.equal(res.headers.get("x-albireo-cache-read"), "10000");
    assert.equal(res.headers.get("x-albireo-cache-write"), "1000");
    assert.equal(res.headers.get("x-albireo-cache-tokens"), "10000");
    assert.match(res.headers.get("x-albireo-route") || "", /^(lead|sidekick); model=/);
    assert.ok(res.headers.get("x-albireo-cost-usd"));
    assert.ok(res.headers.get("x-albireo-baseline-usd"));
    assert.ok(res.headers.get("x-albireo-saved-usd"));
    assert.match(res.headers.get("access-control-expose-headers") || "", /x-albireo-saved-usd/);
    const row = sqlite.prepare(`SELECT * FROM usage_log`).get() as Record<string, unknown>;
    assert.equal(row.promptTokens, 12_000);
    assert.equal(row.cachedTokens, 10_000);
    assert.equal(row.cacheWriteTokens, 1000);
    assert.equal(row.uncachedInputTokens, 1000);
    assert.equal(row.baselineModel, "anthropic/claude-sonnet-5.5");
    assert.ok(typeof row.baselineUsd === "number" && typeof row.savedUsd === "number");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("gateway streaming: bytes pass through, usage SSE comment appended, row logged; trailer opt-out", async () => {
  for (const optOut of [false, true]) {
    const { sqlite, env, ctx, waits, raw } = await gatewayEnv();
    const sse = [
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_s", usage: { input_tokens: 10, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 } } })}`,
      "",
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } })}`,
      "",
    ].join("\n");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    try {
      const url = new URL("https://albireo.test/v1/messages");
      const headers: Record<string, string> = { "x-api-key": raw, "content-type": "application/json" };
      if (optOut) headers["x-albireo-usage-trailer"] = "0";
      const res = await handleGateway(new Request(url, {
        method: "POST", headers,
        body: JSON.stringify({ model: "albireo/vega", stream: true, max_tokens: 64000, messages: [{ role: "user", content: "Review the security architecture" }] }),
      }), env, ctx, url);
      const text = await res.text();
      await Promise.all(waits);
      assert.ok(text.startsWith(sse));
      const m = text.match(/^: x-albireo-usage (.+)$/m);
      if (optOut) {
        assert.equal(m, null);
      } else {
        assert.ok(m, "expected usage comment");
        const j = JSON.parse(m![1]);
        assert.equal(j.tokensIn, 5010);
        assert.equal(j.cacheRead, 5000);
        assert.equal(j.tokensOut, 42);
        assert.equal(j.baselineModel, "anthropic/claude-sonnet-5.5");
      }
      assert.match(res.headers.get("x-albireo-route") || "", /model=/);
      const row = sqlite.prepare(`SELECT promptTokens, cachedTokens, completionTokens FROM usage_log`).get() as Record<string, number>;
      assert.deepEqual({ ...row }, { promptTokens: 5010, cachedTokens: 5000, completionTokens: 42 });
    } finally {
      globalThis.fetch = realFetch;
    }
  }
});

test("power-plan platform-key requests are admitted and billable caller routing controls are stripped", async () => {
  const { sqlite, env, ctx, waits, raw } = await gatewayEnv();
  sqlite.prepare(`INSERT INTO user_plan (userId, plan, comped, grantedAt, updatedAt) VALUES ('u1', 'power', 0, ?, ?)`)
    .run(new Date().toISOString(), new Date().toISOString());
  const powerRaw = "alb_power_plan_key";
  const powerHash = createHash("sha256").update(powerRaw).digest("hex");
  sqlite.prepare(`INSERT INTO api_key (id, userId, name, prefix, hash, createdAt) VALUES ('kpower','u1','t','alb_power',?,'2026-01-01')`).run(powerHash);
  delete (env as Record<string, unknown>).ALLOW_PLATFORM_KEY_PAID;
  let upstreamBody: Record<string, unknown> | null = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    upstreamBody = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({
      id: "gen-power",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const url = new URL("https://albireo.test/v1/chat/completions");
    const res = await handleGateway(new Request(url, {
      method: "POST",
      headers: { authorization: `Bearer ${powerRaw}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "albireo/vega",
        messages: [{ role: "user", content: "hi" }],
        models: ["anthropic/claude-opus-5.5"],
        route: "fallback",
        provider: { order: ["evil"], ignore: ["cheap"] },
        plugins: [{ id: "web" }],
        transforms: ["middle-out"],
        preset: "costly",
        web_search_options: { search_context_size: "high" },
      }),
    }), env, ctx, url);
    assert.equal(res.status, 200);
    assert.ok(upstreamBody);
    const fwd = upstreamBody as unknown as Record<string, unknown>;
    for (const key of ["models", "route", "plugins", "transforms", "preset", "web_search_options"]) {
      assert.equal(fwd[key], undefined, `${key} leaked`);
    }
    assert.notDeepEqual(fwd.provider, { order: ["evil"], ignore: ["cheap"] });
    await Promise.all(waits);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("pre-output sidekick stream failures fail over before forwarding any bytes and attempts are not customer calls", async () => {
  const { sqlite, db, env, ctx, waits, raw } = await (async () => {
    const g = await gatewayEnv();
    return { ...g, db: g.env.DB };
  })();
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response([
        'data: {"id":"gen-fail","usage":{"prompt_tokens":7,"completion_tokens":1,"cost":0.0002}}',
        'data: {"error":{"message":"provider overloaded","code":503}}',
        "",
      ].join("\n\n"), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    const sse = [
      'data: {"id":"gen-lead","choices":[{"delta":{"role":"assistant"}}]}',
      'data: {"id":"gen-lead","choices":[{"delta":{"content":"hello"}}]}',
      'data: {"id":"gen-lead","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3}}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  try {
    const url = new URL("https://albireo.test/v1/chat/completions");
    const res = await handleGateway(new Request(url, {
      method: "POST",
      headers: { authorization: `Bearer ${raw}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "albireo/vega", stream: true, messages: [{ role: "user", content: "hi" }] }),
    }), env, ctx, url);
    assert.equal(res.status, 200);
    assert.equal(calls, 2);
    assert.equal(res.headers.get("x-albireo-fallback"), "sidekick_preoutput_error");
    const text = await res.text();
    assert.ok(text.includes("hello"));
    assert.ok(!text.includes("provider overloaded"), "failed attempt bytes must not reach the client");
    await Promise.all(waits);
    const rows = sqlite.prepare(`SELECT fallback, model, ttftMs, promptTokens, costUsd FROM usage_log ORDER BY rowid`).all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].fallback, "attempt:sidekick_preoutput_error");
    assert.equal(rows[0].promptTokens, 7, "usage already seen in the failed pre-output stream is still settled");
    assert.equal(rows[0].costUsd, 0.0002);
    assert.equal(rows[1].fallback, "sidekick_preoutput_error");
    assert.equal(typeof rows[1].ttftMs, "number");
    const summary = await usageSummary(db, "u1", "7d");
    assert.equal(summary.totals.calls, 1, "failed fallback attempt must not be a second customer call");
    assert.equal(summary.totals.fallbackCalls, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("client cancellation settles streaming usage exactly once", async () => {
  const { sqlite, env, ctx, waits, raw } = await gatewayEnv();
  let cancelledUpstream = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => { cancelledUpstream = true; });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"id":"gen-cancel","choices":[{"delta":{"content":"partial"}}]}\n\n',
        ));
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  try {
    const url = new URL("https://albireo.test/v1/chat/completions");
    const res = await handleGateway(new Request(url, {
      method: "POST",
      headers: { authorization: `Bearer ${raw}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "albireo/vega", stream: true, messages: [{ role: "user", content: "hi" }] }),
    }), env, ctx, url);
    assert.equal(res.status, 200);
    assert.ok(res.body);
    await res.body.cancel();
    await Promise.all(waits);
    assert.equal(cancelledUpstream, true);
    const rows = sqlite.prepare(`SELECT id, promptTokens, completionTokens FROM usage_log`).all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1, "cancelled stream must be settled exactly once");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("uncovered atomic Orbit settlement rejects a non-streaming VM-key response with 402", async () => {
  const { sqlite, env, ctx, waits } = await gatewayEnv();
  const rawKey = "alb_vm_settlement_race_key";
  const hash = createHash("sha256").update(rawKey).digest("hex");
  const t = new Date().toISOString();
  sqlite.prepare(
    `INSERT INTO orbit_vm (id, userId, status, harness, region, hostname, provider, providerRef, agentTokenHash, connectedAt, createdAt, updatedAt)
     VALUES ('vm-settle', 'u1', 'running', 'hermes', 'eu', 'orbit-eu-test.vm', 'mock', 'mock:vm-settle', NULL, NULL, ?, ?)`,
  ).run(t, t);
  sqlite.prepare(
    `INSERT INTO api_key (id, userId, name, prefix, hash, createdAt, vmId) VALUES ('k-vm-settle', 'u1', 'Orbit VM', 'alb_vm', ?, ?, 'vm-settle')`,
  ).run(hash, t);
  const now = new Date();
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  sqlite.prepare(
    `INSERT INTO orbit_usage (userId, periodStart, miraRequests, allowanceUsedUsd, exaSearches, exaCrawls) VALUES ('u1', ?, 0, 14.999, 0, 0)`,
  ).run(periodStart);

  let fetched = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetched = true;
    return new Response(JSON.stringify({
      id: "gen-costly",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.01 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const url = new URL("https://albireo.test/v1/chat/completions");
    const res = await handleGateway(new Request(url, {
      method: "POST",
      headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "albireo/vega", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
    }), env, ctx, url);
    assert.equal(fetched, true, "the race is only knowable after the upstream cost returns");
    assert.equal(res.status, 402);
    const body = await res.json() as { error: { type: string } };
    assert.equal(body.error.type, "insufficient_credits");
    await Promise.all(waits);
    const usage = sqlite.prepare(`SELECT allowanceUsedUsd FROM orbit_usage WHERE userId = 'u1'`).get() as { allowanceUsedUsd: number };
    assert.ok(Math.abs(usage.allowanceUsedUsd - 15) < 1e-8, "the covered remainder is still settled exactly once");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("revoked keys leave the five-second auth cache and fail closed after TTL expiry", async () => {
  const { sqlite, env, ctx } = await gatewayEnv();
  const rawKey = "alb_revocation_ttl_key";
  const hash = createHash("sha256").update(rawKey).digest("hex");
  sqlite.prepare(`INSERT INTO api_key (id, userId, name, prefix, hash, createdAt) VALUES ('k-revoke','u1','t','alb_rev',?,'2026-01-01')`).run(hash);
  const url = new URL("https://albireo.test/v1/chat/completions");
  const request = () => new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
    body: "null", // auth runs before the intentional 400, so no upstream fetch is needed
  });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    assert.equal((await handleGateway(request(), env, ctx, url)).status, 400);
    sqlite.prepare(`UPDATE api_key SET revokedAt = ? WHERE id = 'k-revoke'`).run(new Date().toISOString());
    assert.equal((await handleGateway(request(), env, ctx, url)).status, 400, "positive auth cache may live only within the short TTL");
    now += 5_001;
    assert.equal((await handleGateway(request(), env, ctx, url)).status, 401, "expired cache entry must re-read revokedAt");
  } finally {
    Date.now = realNow;
  }
});
