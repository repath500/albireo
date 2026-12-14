// Unit tests for the Cloudflare Worker gateway P0 fixes (run via esbuild + node --test).
import assert from "node:assert/strict";
import test from "node:test";
import { buildForwardBody, decideRoute, handleGateway } from "./gateway";
import { STATIC_CODE_CACHE_CONTROL, STATIC_MEDIA_CACHE_CONTROL, withStaticAssetCache } from "./platform-static";

const VEGA = { id: "albireo/vega", lead: "anthropic/claude-sonnet-5.5", sidekick: "qwen/qwen4-35b-a3b" };
const ALTAIR = { id: "albireo/altair", lead: "z-ai/glm-5.4", sidekick: "particle-ai/particle-1" };

test("passing test outputs ('0 tests failed', '0 fail') do not trigger stumble_escalation", () => {
  for (const out of [
    "=== 42 passed, 0 tests failed in 0.4s ===",
    "12 pass\n0 fail\nRan 12 tests across 2 files.",
  ]) {
    const d = decideRoute(
      [
        { role: "user", content: "run tests" },
        { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: out },
      ],
      VEGA,
      "medium",
      "balanced",
    );
    assert.equal(d.reason, "tool_continuation", `unexpected escalation on: ${out}`);
    assert.equal(d.role, "sidekick");
  }
});

test("Read/Grep tool outputs containing TypeError do not escalate, while Bash TypeError does", () => {
  const readDec = decideRoute(
    [
      { role: "user", content: "read err.ts" },
      { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "err.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "throw new TypeError('bad');" }] },
    ],
    VEGA,
    "medium",
    "balanced",
  );
  assert.equal(readDec.reason, "tool_continuation");

  const bashDec = decideRoute(
    [
      { role: "user", content: "run tests" },
      { role: "assistant", content: [{ type: "tool_use", id: "tu_2", name: "Bash", input: { command: "npm test" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_2", content: "TypeError: cannot read properties" }] },
    ],
    VEGA,
    "medium",
    "balanced",
  );
  assert.equal(bashDec.reason, "stumble_escalation");
  assert.equal(bashDec.role, "lead");
});

test("Claude Code <system-reminder> blocks are stripped before length & ARCH_RE checks", () => {
  const reminder = "<system-reminder>" + "architecture design plan auth ".repeat(40) + "</system-reminder>";
  const d = decideRoute(
    [{ role: "user", content: `${reminder}\nrename foo to bar` }],
    VEGA,
    "medium",
    "balanced",
  );
  assert.equal(d.reason, "boundary_sidekick");
  assert.equal(d.role, "sidekick");
});

test("buildForwardBody forwards effort upstream on Anthropic /v1/messages", () => {
  const anthLead = buildForwardBody(
    { model: "albireo/vega", messages: [{ role: "user", content: "design auth" }] },
    { pairId: "albireo/vega", role: "lead", model: "anthropic/claude-sonnet-5.5", reason: "boundary_lead", effort: "high" },
    false,
  );
  assert.deepEqual(anthLead.fwd.output_config, { effort: "high" });

  const particleSidekick = buildForwardBody(
    { model: "albireo/altair", messages: [{ role: "user", content: "rename x" }] },
    { pairId: "albireo/altair", role: "sidekick", model: "particle-ai/particle-1", reason: "boundary_sidekick", effort: "low" },
    false,
  );
  assert.deepEqual(particleSidekick.fwd.reasoning, { effort: "low" });
});

test("platform-key billing gate rejects paid pairs without BYOK key with 402", async () => {
  const stubDb = {
    prepare() {
      return {
        bind() { return this; },
        async first() { return { keyId: "k1", userId: "u1", ciphertext: null, iv: null }; },
        async run() { return { success: true }; },
      };
    },
  };
  const env = {
    DB: stubDb as never,
    ENCRYPTION_KEY: "",
    BETTER_AUTH_URL: "https://albireo.founder2app.workers.dev",
    OPENROUTER_API_KEY: "sk-or-platform-secret",
  };
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const url = new URL("https://albireo.founder2app.workers.dev/v1/chat/completions");
  const req = new Request(url, {
    method: "POST",
    headers: { authorization: "Bearer alb_test_no_byok", "content-type": "application/json" },
    body: JSON.stringify({ model: "albireo/rigel", messages: [{ role: "user", content: "hi" }] }),
  });
  const res = await handleGateway(req, env, ctx, url);
  assert.equal(res.status, 402);
  const body = (await res.json()) as { error: { type: string } };
  assert.equal(body.error.type, "insufficient_credits");
});



test("static cache: short revalidating cache for code, long for media, none for HTML", () => {
  const original = new Response("body", { status: 200, headers: { "content-type": "text/css" } });
  const css = withStaticAssetCache("/site-bundle.css", original);
  assert.equal(css.headers.get("cache-control"), STATIC_CODE_CACHE_CONTROL);
  assert.equal(withStaticAssetCache("/img/a.webp", new Response("x")).headers.get("cache-control"), STATIC_MEDIA_CACHE_CONTROL);
  assert.equal(css.headers.get("content-type"), "text/css");
  const html = new Response("html");
  assert.equal(withStaticAssetCache("/index.html", html), html);
  assert.equal(withStaticAssetCache("/api/me", html), html);
});

test("buildForwardBody strips caller-controlled billable routing on the platform key but preserves BYOK passthrough", () => {
  const decision = { pairId: "albireo/vega", role: "sidekick" as const, model: "qwen/qwen4-35b-a3b", reason: "boundary_sidekick" as const, effort: "low" as const };
  const body = {
    model: "albireo/vega",
    messages: [{ role: "user", content: "rename x" }],
    models: ["anthropic/claude-opus-5.5"],
    route: "fallback",
    provider: { order: ["expensive-evil"], allow_fallbacks: true },
    plugins: [{ id: "web" }],
    transforms: ["middle-out"],
    preset: "costly",
    web_search_options: { search_context_size: "high" },
  };
  const platform = buildForwardBody(body, decision, true, true).fwd;
  for (const key of ["models", "route", "plugins", "transforms", "preset", "web_search_options"]) {
    assert.equal(platform[key], undefined, `${key} leaked to platform-key upstream`);
  }
  assert.notDeepEqual(platform.provider, body.provider, "caller provider override must not survive platform-key sanitisation");
  assert.notDeepEqual(platform.provider, body.provider);
  assert.equal((platform.provider as Record<string, unknown>).order, undefined);

  const byok = buildForwardBody(body, decision, true, false).fwd;
  assert.deepEqual(byok.models, body.models);
  assert.equal(byok.route, body.route);
  assert.deepEqual(byok.provider, body.provider);
  assert.deepEqual(byok.plugins, body.plugins);
  assert.deepEqual(byok.transforms, body.transforms);
});

test("JSON null and non-object bodies are 400s, not 500s", async () => {
  const stubDb = {
    prepare() {
      return {
        bind() { return this; },
        async first() { return { keyId: "k1", userId: "u1", ciphertext: null, iv: null }; },
        async run() { return { success: true }; },
      };
    },
  };
  const env = {
    DB: stubDb as never,
    ENCRYPTION_KEY: "",
    BETTER_AUTH_URL: "https://albireo.test",
    OPENROUTER_API_KEY: "sk-or-platform-secret",
  };
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  for (const raw of ["null", "[]", "42"]) {
    const url = new URL("https://albireo.test/v1/chat/completions");
    const res = await handleGateway(new Request(url, {
      method: "POST",
      headers: { authorization: "Bearer alb_test_no_byok", "content-type": "application/json" },
      body: raw,
    }), env, ctx, url);
    assert.equal(res.status, 400, raw);
  }
});

test("exploration-phase Lead stickiness keeps Lead through initial reads on hard issues, then hands off after edit", () => {
  const hardIssue = "Fix MRO marker inheritance across multiple base classes in pytest. ".repeat(8); // > 300 chars
  // Turn 2: after Lead's first grep_search, no edit yet -> stays on Lead (exploration_lead)
  const t2 = decideRoute(
    [
      { role: "user", content: hardIssue },
      { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "grep_search", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "src/_pytest/mark/structures.py:350: def get_unpacked_marks" },
    ],
    ALTAIR,
    "medium",
    "balanced",
  );
  assert.equal(t2.role, "lead");
  assert.equal(t2.reason, "exploration_lead");

  // Once Lead makes an edit_file, subsequent clean tool continuations hand off to Sidekick
  const t3 = decideRoute(
    [
      { role: "user", content: hardIssue },
      { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "def get_unpacked_marks(obj): ..." },
      { role: "assistant", tool_calls: [{ id: "c2", type: "function", function: { name: "edit_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c2", content: "Updated structures.py cleanly." },
    ],
    ALTAIR,
    "medium",
    "balanced",
  );
  assert.equal(t3.role, "sidekick");
  assert.equal(t3.reason, "tool_continuation");
});

test("spin guard escalates early on zero-edit exploration (4 turns) and periodically (5 turns) on balanced", () => {
  const msgs: unknown[] = [{ role: "user", content: "fix bug" }];
  for (let i = 1; i <= 4; i++) {
    msgs.push({
      role: "assistant",
      tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: `f${i}.ts` }) } }],
    });
    msgs.push({ role: "tool", tool_call_id: `c${i}`, content: `file ${i}` });
  }
  const d = decideRoute(msgs, VEGA, "medium", "balanced");
  assert.equal(d.role, "lead");
  assert.equal(d.reason, "spin_escalation");
});

test("post-escalation Lead diagnosis ownership keeps Lead on its requested read_file, then hands off after edit", () => {
  const DENEB = { id: "albireo/deneb", lead: "google/gemini-4-neon", sidekick: "thinkingmachines/inkling-2-small" };
  // Replay of the historical Requests failure:
  // Turn 7 failed a test -> Turn 8 escalated to Lead, Lead called read_file -> Turn 9 must stay on Lead (lead_diagnosis).
  const turn9Msgs = [
    { role: "user", content: "fix cookie domain matching" },
    { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{\"cmd\":\"pytest\"}" } }] },
    { role: "tool", tool_call_id: "c1", content: "1 failed, exit code 1" },
    { role: "assistant", tool_calls: [{ id: "c2", type: "function", function: { name: "read_file", arguments: "{\"path\":\"requests/cookies.py\"}" } }] },
    { role: "tool", tool_call_id: "c2", content: "def merge_cookies(...):" },
  ];
  const dStateful = decideRoute(turn9Msgs, DENEB, "medium", "balanced", {
    role: "lead",
    model: DENEB.lead,
    leadDiagnosisRemaining: 2,
  });
  assert.equal(dStateful.role, "lead");
  assert.equal(dStateful.reason, "lead_diagnosis");

  // Even without warm isolate state, stateless fallback detects error -> Lead read -> read_result.
  const dStateless = decideRoute(turn9Msgs, DENEB, "medium", "balanced");
  assert.equal(dStateless.role, "lead");
  assert.equal(dStateless.reason, "lead_diagnosis");

  // Once the Lead calls edit_file, turn 10 hands off to Sidekick cleanly.
  const turn10Msgs = [
    ...turn9Msgs,
    { role: "assistant", tool_calls: [{ id: "c3", type: "function", function: { name: "edit_file", arguments: "{\"path\":\"requests/cookies.py\",\"old_string\":\"a\"}" } }] },
    { role: "tool", tool_call_id: "c3", content: "Updated requests/cookies.py" },
  ];
  const dAfterEdit = decideRoute(turn10Msgs, DENEB, "medium", "balanced", {
    role: "lead",
    model: DENEB.lead,
    leadDiagnosisRemaining: 1,
  });
  assert.equal(dAfterEdit.role, "sidekick");
  assert.equal(dAfterEdit.reason, "tool_continuation");
});

test("redundant reads trigger stall_escalation while paginated reads do not", () => {
  const dup = decideRoute(
    [
      { role: "user", content: "fix bug" },
      { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.py\",\"start_line\":1}" } }] },
      { role: "tool", tool_call_id: "c1", content: "line 1" },
      { role: "assistant", tool_calls: [{ id: "c2", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.py\",\"start_line\":1}" } }] },
      { role: "tool", tool_call_id: "c2", content: "line 1" },
    ],
    VEGA,
    "medium",
    "balanced",
  );
  assert.equal(dup.role, "lead");
  assert.equal(dup.reason, "stall_escalation");

  const paged = decideRoute(
    [
      { role: "user", content: "fix bug" },
      { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.py\",\"start_line\":1}" } }] },
      { role: "tool", tool_call_id: "c1", content: "line 1" },
      { role: "assistant", tool_calls: [{ id: "c2", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.py\",\"start_line\":100}" } }] },
      { role: "tool", tool_call_id: "c2", content: "line 100" },
    ],
    VEGA,
    "medium",
    "balanced",
  );
  assert.equal(paged.role, "sidekick");
  assert.equal(paged.reason, "tool_continuation");
});

test("edit loop (3 edits to same file+hunk) triggers stumble_escalation in Worker", () => {
  const edit = (id: string) => [
    { role: "assistant", tool_calls: [{ id, type: "function", function: { name: "edit_file", arguments: "{\"path\":\"a.go\",\"old_string\":\"func A() {\"}" } }] },
    { role: "tool", tool_call_id: id, content: "ok" },
  ];
  const d = decideRoute(
    [{ role: "user", content: "fix a.go" }, ...edit("e1"), ...edit("e2"), ...edit("e3")],
    VEGA,
    "medium",
    "balanced",
  );
  assert.equal(d.role, "lead");
  assert.equal(d.reason, "stumble_escalation");
});
