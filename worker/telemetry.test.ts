// Unit tests for worker/telemetry.ts (run via esbuild + node --test, like gateway.test.ts).
import assert from "node:assert/strict";
import test from "node:test";
import {
  baselineModelFor,
  cacheMultipliers,
  chargedUsd,
  computeTelemetry,
  decodeCursor,
  encodeCursor,
  modelPrice,
  parseBaselineEnv,
  percentile,
  telemetryHeaders,
  telemetrySseComment,
  sseDataHasUsableOutput,
  usageFromRaw,
  usageFromSse,
} from "./telemetry";

const close = (a: number | null, b: number, eps = 1e-9) => {
  assert.ok(a !== null, "expected a number, got null");
  assert.ok(Math.abs((a as number) - b) < eps, `${a} != ${b}`);
};

/* ---------- parsing ---------- */

test("OpenAI/OpenRouter non-streaming: prompt_tokens includes cached + cache_write; cost and reasoning captured", () => {
  const u = usageFromRaw(JSON.stringify({
    id: "gen-1",
    provider: "Anthropic",
    choices: [{ finish_reason: "stop", message: { content: "hi" } }],
    usage: {
      prompt_tokens: 10_000,
      completion_tokens: 500,
      prompt_tokens_details: { cached_tokens: 8000, cache_write_tokens: 1500 },
      completion_tokens_details: { reasoning_tokens: 120 },
      cost: 0.0123,
    },
  }));
  assert.equal(u.promptTokens, 10_000);
  assert.equal(u.cachedTokens, 8000);
  assert.equal(u.cacheWriteTokens, 1500);
  assert.equal(u.completionTokens, 500);
  assert.equal(u.reasoningTokens, 120);
  assert.equal(u.costUsd, 0.0123);
  assert.equal(u.provider, "Anthropic");
  assert.equal(u.generationId, "gen-1");
  assert.equal(u.finishReason, "stop");
});

test("Anthropic non-streaming: total input = input_tokens + cache read + cache creation", () => {
  const u = usageFromRaw(JSON.stringify({
    id: "msg_1",
    type: "message",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 50, cache_read_input_tokens: 9000, cache_creation_input_tokens: 950, output_tokens: 300 },
  }));
  assert.equal(u.promptTokens, 10_000);
  assert.equal(u.cachedTokens, 9000);
  assert.equal(u.cacheWriteTokens, 950);
  assert.equal(u.completionTokens, 300);
  assert.equal(u.finishReason, "end_turn");
});

test("Anthropic streaming: message_start input + message_delta output", () => {
  const sse = [
    "event: message_start",
    `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_2", usage: { input_tokens: 20, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0, output_tokens: 1 } } })}`,
    "",
    "event: content_block_delta",
    `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } })}`,
    "",
    "event: message_delta",
    `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 812 } })}`,
    "",
    `data: ${JSON.stringify({ type: "message_stop" })}`,
  ].join("\n");
  const u = usageFromSse(sse);
  assert.equal(u.promptTokens, 4020);
  assert.equal(u.cachedTokens, 4000);
  assert.equal(u.cacheWriteTokens, 0);
  assert.equal(u.completionTokens, 812);
  assert.equal(u.finishReason, "tool_use");
  assert.equal(u.generationId, "msg_2");
});

test("OpenAI/OpenRouter streaming: final usage chunk, [DONE] ignored", () => {
  const sse = [
    `data: ${JSON.stringify({ id: "gen-3", provider: "Alibaba", choices: [{ delta: { content: "a" } }] })}`,
    `data: ${JSON.stringify({ id: "gen-3", choices: [{ delta: {}, finish_reason: "tool_calls" }] })}`,
    `: OPENROUTER PROCESSING`,
    `data: ${JSON.stringify({ id: "gen-3", choices: [], usage: { prompt_tokens: 3000, completion_tokens: 90, prompt_tokens_details: { cached_tokens: 2048 }, cost: 0.0004 } })}`,
    "data: [DONE]",
  ].join("\n");
  const u = usageFromSse(sse);
  assert.equal(u.promptTokens, 3000);
  assert.equal(u.cachedTokens, 2048);
  assert.equal(u.completionTokens, 90);
  assert.equal(u.finishReason, "tool_calls");
  assert.equal(u.provider, "Alibaba");
  assert.equal(u.costUsd, 0.0004);
});

test("OpenRouter Responses-style usage (input_tokens + input_tokens_details) is not mistaken for Anthropic", () => {
  const u = usageFromRaw(JSON.stringify({
    usage: { input_tokens: 1000, output_tokens: 10, input_tokens_details: { cached_tokens: 600 }, output_tokens_details: { reasoning_tokens: 4 } },
  }));
  assert.equal(u.promptTokens, 1000);
  assert.equal(u.cachedTokens, 600);
  assert.equal(u.reasoningTokens, 4);
});

test("provider BYOK on OpenRouter adds upstream_inference_cost to the fee", () => {
  const u = usageFromRaw(JSON.stringify({
    usage: { prompt_tokens: 10, completion_tokens: 1, cost: 0.0001, is_byok: true, cost_details: { upstream_inference_cost: 0.002 } },
  }));
  close(u.costUsd, 0.0021);
});

test("garbage and missing usage leave zeros", () => {
  const u = usageFromRaw("not json");
  assert.equal(u.promptTokens, 0);
  assert.equal(u.costUsd, null);
  assert.equal(usageFromRaw(null).promptTokens, 0);
});


test("first usable SSE output ignores role-only, keep-alive and usage events but counts text and tools", () => {
  assert.equal(sseDataHasUsableOutput(': OPENROUTER PROCESSING'), false);
  assert.equal(sseDataHasUsableOutput('data: {"choices":[{"delta":{"role":"assistant"}}]}'), false);
  assert.equal(sseDataHasUsableOutput('data: {"choices":[],"usage":{"prompt_tokens":10}}'), false);
  assert.equal(sseDataHasUsableOutput('data: {"choices":[{"delta":{"content":"h"}}]}'), true);
  assert.equal(sseDataHasUsableOutput('data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"read_file"}}]}}]}'), true);
  assert.equal(sseDataHasUsableOutput('data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}'), false);
  assert.equal(sseDataHasUsableOutput('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"h"}}'), true);
  assert.equal(sseDataHasUsableOutput('data: {"type":"content_block_start","content_block":{"type":"tool_use","name":"read_file"}}'), true);
});

/* ---------- prices and cache multipliers ---------- */

test("cache multipliers follow provider docs", () => {
  assert.deepEqual(cacheMultipliers("anthropic/claude-haiku-5.5"), { read: 0.1, write: 1.25 });
  assert.deepEqual(cacheMultipliers("anthropic/claude-sonnet-5.5"), { read: 0.05, write: 1.25 });
  assert.deepEqual(cacheMultipliers("anthropic/claude-opus-5.5"), { read: 0.05, write: 1.25 });
  assert.deepEqual(cacheMultipliers("anthropic/claude-fable-5.2"), { read: 0.025, write: 1.25 });
  assert.deepEqual(cacheMultipliers("openai/gpt-6.2-sol"), { read: 0.05, write: 1.25 });
  assert.deepEqual(cacheMultipliers("openai/gpt-6-luna"), { read: 0.1, write: 1.25 });
  assert.deepEqual(cacheMultipliers("openai/gpt-4o"), { read: 0.5, write: 1 });
  assert.deepEqual(cacheMultipliers("google/gemini-4-neon"), { read: 0.25, write: 1 });
  assert.deepEqual(cacheMultipliers("qwen/qwen4-35b-a3b"), { read: 0.1, write: 1.25 });
  assert.deepEqual(cacheMultipliers("unknown/model"), { read: 1, write: 1 });
});

test("modelPrice: catalog, :free, unknown", () => {
  assert.equal(modelPrice("anthropic/claude-sonnet-5.5")?.inputUsd, 2);
  assert.equal(modelPrice("nvidia/nemotron-3-ultra:free")?.outputUsd, 0);
  assert.equal(modelPrice("meta/muse-wonder"), null);
});

/* ---------- baseline selection ---------- */

test("baseline defaults to the pair Lead; overrides by pair and sky/*", () => {
  assert.equal(baselineModelFor("albireo/vega", null), "anthropic/claude-sonnet-5.5");
  assert.equal(baselineModelFor("vega", null), "anthropic/claude-sonnet-5.5");
  assert.equal(baselineModelFor("sky/my-stack", "anthropic/claude-opus-5.5"), "anthropic/claude-opus-5.5");
  const o = parseBaselineEnv('{"albireo/rigel":"anthropic/claude-sonnet-5.5","sky/*":"openai/gpt-6.1-sol","bad":3}');
  assert.equal(baselineModelFor("albireo/rigel", null, o), "anthropic/claude-sonnet-5.5");
  assert.equal(baselineModelFor("sky/x", "anthropic/claude-opus-5.5", o), "openai/gpt-6.1-sol");
  assert.deepEqual(parseBaselineEnv("{nope"), {});
});

/* ---------- per-call telemetry ---------- */

test("Sidekick call on Vega: priced components, route savings vs Sonnet list", () => {
  // qwen4-35b-a3b: $0.06 in / $0.36 out, cache read 0.1x, write 1.25x
  const t = computeTelemetry({
    model: "qwen/qwen4-35b-a3b", pairId: "albireo/vega", pairLead: "anthropic/claude-sonnet-5.5",
    promptTokens: 100_000, completionTokens: 10_000, cachedTokens: 80_000, cacheWriteTokens: 10_000,
  });
  assert.equal(t.uncachedInputTokens, 10_000);
  close(t.inputUsd, (10_000 * 0.06) / 1e6);
  close(t.cacheReadUsd, (80_000 * 0.06 * 0.1) / 1e6);
  close(t.cacheWriteUsd, (10_000 * 0.06 * 1.25) / 1e6);
  close(t.outputUsd, (10_000 * 0.36) / 1e6);
  const priced = (10_000 * 0.06 + 80_000 * 0.006 + 10_000 * 0.075 + 10_000 * 0.36) / 1e6;
  close(t.costUsd, priced);
  assert.equal(t.baselineModel, "anthropic/claude-sonnet-5.5");
  const baseline = (100_000 * 2 + 10_000 * 10) / 1e6; // $0.30
  close(t.baselineUsd, baseline);
  const noCache = (100_000 * 0.06 + 10_000 * 0.36) / 1e6;
  close(t.routeSavedUsd, baseline - noCache);
  close(t.cacheSavedUsd, noCache - priced);
  close(t.savedUsd, baseline - priced);
  // route + cache decomposes the total saving when cost is priced locally
  close((t.routeSavedUsd ?? 0) + (t.cacheSavedUsd ?? 0), t.savedUsd as number);
});

test("Lead call with cache reads: route saving 0, cache saving positive", () => {
  const t = computeTelemetry({
    model: "anthropic/claude-sonnet-5.5", pairId: "albireo/vega",
    promptTokens: 50_000, completionTokens: 1000, cachedTokens: 45_000,
  });
  close(t.routeSavedUsd, 0);
  close(t.cacheSavedUsd, (45_000 * 2 * 0.95) / 1e6);
  assert.ok((t.savedUsd ?? 0) > 0);
});

test("negative savings: cache writes with no reads cost more than baseline", () => {
  const t = computeTelemetry({
    model: "anthropic/claude-sonnet-5.5", pairId: "albireo/vega",
    promptTokens: 20_000, completionTokens: 100, cacheWriteTokens: 20_000,
  });
  close(t.cacheSavedUsd, -(20_000 * 2 * 0.25) / 1e6);
  assert.ok((t.savedUsd ?? 0) < 0, "writes-only call should show a loss vs baseline");
});

test("negative savings: routed model pricier than an overridden baseline", () => {
  const t = computeTelemetry({
    model: "anthropic/claude-opus-5.5", pairId: "albireo/rigel",
    promptTokens: 10_000, completionTokens: 1000,
    baselineOverrides: { "albireo/rigel": "anthropic/claude-sonnet-5.5" },
  });
  close(t.routeSavedUsd, (10_000 * 2 + 1000 * 10) / 1e6 - (10_000 * 4 + 1000 * 20) / 1e6);
  assert.ok((t.savedUsd ?? 0) < 0);
});

test("upstream cost wins for costUsd; unpriced models keep upstream cost but no components", () => {
  const a = computeTelemetry({
    model: "qwen/qwen4-35b-a3b", pairId: "albireo/vega", promptTokens: 1000, completionTokens: 100, upstreamCostUsd: 0.5,
  });
  assert.equal(a.costUsd, 0.5);
  close(a.savedUsd, (1000 * 2 + 100 * 10) / 1e6 - 0.5);
  const b = computeTelemetry({
    model: "meta/muse-spark-1.3", pairId: "albireo/meta-i", promptTokens: 1000, completionTokens: 100, upstreamCostUsd: 0.001,
  });
  assert.equal(b.inputUsd, null);
  assert.equal(b.costUsd, 0.001);
  assert.equal(b.baselineUsd, null); // meta/muse-wonder is unpriced: no baseline claimed
  assert.equal(b.savedUsd, null);
  const c = computeTelemetry({ model: "meta/muse-spark-1.3", pairId: "albireo/meta-i", promptTokens: 1, completionTokens: 1 });
  assert.equal(c.costUsd, null);
});

test("cache counts are clamped to total input", () => {
  const t = computeTelemetry({
    model: "anthropic/claude-haiku-5.5", pairId: "albireo/anthropic-i",
    promptTokens: 100, completionTokens: 0, cachedTokens: 90, cacheWriteTokens: 50,
  });
  assert.equal(t.cacheReadTokens, 90);
  assert.equal(t.cacheWriteTokens, 10);
  assert.equal(t.uncachedInputTokens, 0);
});

test("headers and SSE trailer", () => {
  const t = computeTelemetry({
    model: "qwen/qwen4-35b-a3b", pairId: "albireo/vega", promptTokens: 1000, completionTokens: 10, cachedTokens: 500,
  });
  const h = telemetryHeaders(t);
  assert.equal(h["x-albireo-tokens-in"], "1000");
  assert.equal(h["x-albireo-cache-read"], "500");
  assert.equal(h["x-albireo-cache-write"], "0");
  assert.match(h["x-albireo-cost-usd"], /^\d+\.\d{6}$/);
  assert.ok(h["x-albireo-baseline-usd"]);
  assert.ok(h["x-albireo-saved-usd"]);
  const c = telemetrySseComment("sidekick", "qwen/qwen4-35b-a3b", t);
  assert.ok(c.startsWith(": x-albireo-usage {"));
  assert.ok(c.endsWith("\n\n"));
  assert.equal(JSON.parse(c.slice(": x-albireo-usage ".length)).route, "sidekick");
});

test("ops helpers: charged at published rate, percentiles, cursor round trip", () => {
  close(chargedUsd("albireo/vega", 1e6, 1e6, 1), 0.65 + 3.1);
  assert.equal(chargedUsd("sky/x", 1, 1), null);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
  assert.equal(percentile([], 0.5), null);
  const c = encodeCursor("2026-12-09T10:00:00.000Z", "abc");
  assert.deepEqual(decodeCursor(c), { createdAt: "2026-12-09T10:00:00.000Z", id: "abc" });
  assert.equal(decodeCursor("!!!"), null);
});
