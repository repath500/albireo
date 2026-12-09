// Unit tests for the Cloudflare Worker gateway P0 fixes (run via esbuild + node --test).
import assert from "node:assert/strict";
import test from "node:test";
import { buildForwardBody, decideRoute, handleGateway } from "./gateway";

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

test("spin guard escalates periodically back to Lead after 5 consecutive tool turns on balanced", () => {
  const msgs: unknown[] = [{ role: "user", content: "fix bug" }];
  for (let i = 1; i <= 5; i++) {
    msgs.push({ role: "assistant", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }] });
    msgs.push({ role: "tool", tool_call_id: `c${i}`, content: "file content" });
  }
  const d = decideRoute(msgs, VEGA, "medium", "balanced");
  assert.equal(d.role, "lead");
  assert.equal(d.reason, "spin_escalation");
});
