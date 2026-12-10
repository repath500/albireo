import { test } from "node:test";
import assert from "node:assert/strict";
import { trimOldToolOutput } from "./workspace";

test("trimOldToolOutput leaves small conversations alone", () => {
  const msgs = [{ role: "system", content: "sys" }, { role: "tool", content: "x".repeat(100) }];
  assert.equal(trimOldToolOutput(msgs, 1000, 0), 0);
  assert.equal(msgs[1].content.length, 100);
});

test("trimOldToolOutput trims the oldest tool output first and keeps recent messages", () => {
  const msgs: Array<Record<string, unknown>> = [{ role: "system", content: "sys" }];
  for (let i = 0; i < 10; i++) {
    msgs.push({ role: "assistant", content: null, tool_calls: [{ id: String(i) }] });
    msgs.push({ role: "tool", content: `out${i}:` + "y".repeat(1000) });
  }
  const trimmed = trimOldToolOutput(msgs, 6000, 4);
  assert.ok(trimmed > 0);
  assert.match(String(msgs[2].content), /trimmed/);
  assert.match(String(msgs[msgs.length - 1].content), /^out9:/);
  assert.match(String(msgs[msgs.length - 3].content), /^out8:/);
  const total = msgs.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);
  assert.ok(total <= 6000 + 2000, `total ${total}`);
});
