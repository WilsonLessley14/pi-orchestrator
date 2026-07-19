import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyActivity, foldActivity, renderActivity, renderActivityFixed } from "../src/core/activity.ts";
import type { BuilderEvent } from "../src/core/rpc.ts";

test("emptyActivity starts with no history and empty text", () => {
  const a = emptyActivity(1000);
  assert.deepEqual(a.recent, []);
  assert.equal(a.textTail, "");
});

test("tool_execution_start appends a rolling entry with tool + file + time", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "write", args: { path: "src/db.rs" } }, 100);
  assert.equal(a.recent.length, 1);
  assert.deepEqual(a.recent[0], { tool: "write", file: "src/db.rs", atMs: 100 });
});

test("the log rolls: keeps only the last N tool entries, newest last", () => {
  let a = emptyActivity(0);
  for (let i = 0; i < 8; i++) {
    a = foldActivity(a, { kind: "tool_execution_start", tool: `t${i}`, args: {} }, i * 10);
  }
  // default max is 6 (matches the widget's tool-log region)
  assert.equal(a.recent.length, 6);
  assert.equal(a.recent[0].tool, "t2"); // t0..t1 rolled off
  assert.equal(a.recent.at(-1)!.tool, "t7");
});

test("each entry keeps its own timestamp (ages are per-line)", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "read", args: { path: "a" } }, 1000);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "read", args: { path: "b" } }, 4000);
  const lines = renderActivity(a, 5000); // now = 5s
  // first entry is 4s old, second is 1s old
  assert.ok(lines.some((l) => l.includes("read a") && l.includes("(4s)")));
  assert.ok(lines.some((l) => l.includes("read b") && l.includes("(1s)")));
});

test("a tool with no file arg shows just the tool name", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "bash", args: { cmd: "cargo test" } }, 10);
  const lines = renderActivity(a, 10);
  assert.ok(lines.some((l) => /▸ bash\b/.test(l) && !l.includes("cargo test")));
});

test("message_update text accumulates into the tail (capped)", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "message_update", text: "x".repeat(1000), thinking: "" }, 10, 50);
  a = foldActivity(a, { kind: "message_update", text: "TAILEND", thinking: "" }, 20, 50);
  assert.equal(a.textTail.length, 50);
  assert.ok(a.textTail.endsWith("TAILEND"));
});

test("agent_start clears the text tail but KEEPS the tool log (rolls across turns)", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "write", args: { path: "a.rs" } }, 10);
  a = foldActivity(a, { kind: "message_update", text: "some reply", thinking: "" }, 20);
  a = foldActivity(a, { kind: "agent_start" }, 30);
  assert.equal(a.textTail, "");
  assert.equal(a.recent.length, 1); // history preserved
  assert.equal(a.recent[0].tool, "write");
});

test("foldActivity is pure — does not mutate its input", () => {
  const a = emptyActivity(0);
  const b = foldActivity(a, { kind: "tool_execution_start", tool: "read", args: {} }, 10);
  assert.equal(a.recent.length, 0);
  assert.notEqual(a, b);
  assert.notEqual(a.recent, b.recent);
});

test("renderActivity shows recent tool calls, oldest first, then the text tail", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "read", args: { path: "Cargo.toml" } }, 100);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "write", args: { path: "src/lib.rs" } }, 200);
  a = foldActivity(a, { kind: "message_update", text: "wiring the module tree", thinking: "" }, 300);
  const lines = renderActivity(a, 300);
  const readIdx = lines.findIndex((l) => l.includes("read Cargo.toml"));
  const writeIdx = lines.findIndex((l) => l.includes("write src/lib.rs"));
  const textIdx = lines.findIndex((l) => l.includes("wiring the module"));
  assert.ok(readIdx >= 0 && writeIdx > readIdx && textIdx > writeIdx);
});

test("renderActivity returns nothing when there's no activity yet", () => {
  const a = emptyActivity(0);
  assert.deepEqual(renderActivity(a, 0), []);
});

test("ages recompute against the passed clock (so a repaint makes them tick)", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "read", args: {} }, 1000);
  const at3s = renderActivity(a, 4000)[0];
  const at10s = renderActivity(a, 11000)[0];
  assert.match(at3s, /\(3s\)/);
  assert.match(at10s, /\(10s\)/);
});

test("usage event records lastInputTokens (builder context occupancy)", () => {
  let a = emptyActivity(0);
  assert.equal(a.lastInputTokens, undefined);
  a = foldActivity(a, { kind: "usage", inputTokens: 30140 }, 100);
  assert.equal(a.lastInputTokens, 30140);
  // a later message updates it
  a = foldActivity(a, { kind: "usage", inputTokens: 31000 }, 200);
  assert.equal(a.lastInputTokens, 31000);
});

test("lastInputTokens survives agent_start (context carries across turns)", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "usage", inputTokens: 30000 }, 10);
  a = foldActivity(a, { kind: "agent_start" }, 20);
  assert.equal(a.lastInputTokens, 30000);
});

test("renderActivityFixed hides the thinking region when there's no thinking", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "read", args: { path: "a.rs" } }, 100);
  const body = renderActivityFixed(a, 200, 8, 40);
  assert.equal(body.length, 8); // fixed height
  assert.ok(!body.some((l) => l.includes("thinking")), "no thinking divider when empty");
});

test("renderActivityFixed shows the thinking region + divider when thinking is present", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "read", args: { path: "a.rs" } }, 100);
  a = foldActivity(a, { kind: "message_update", text: "", thinking: "let me wire the db module in" }, 200);
  const body = renderActivityFixed(a, 200, 8, 40);
  assert.equal(body.length, 8);
  assert.ok(body.some((l) => l.includes("thinking")), "divider present");
  assert.ok(body.some((l) => l.includes("wire the db module")), "thinking text shown");
});

test("foldActivity tolerates all event kinds", () => {
  const events: BuilderEvent[] = [
    { kind: "agent_start" },
    { kind: "agent_end", willRetry: false },
    { kind: "tool_execution_start", tool: "t", args: {} },
    { kind: "tool_execution_end", tool: "t", isError: false },
    { kind: "message_update", text: "x", thinking: "" },
    { kind: "usage", inputTokens: 100 },
    { kind: "agent_settled" },
    { kind: "extension_error", message: "e" },
    { kind: "response", id: "1", command: "get_state", success: true },
  ];
  let a = emptyActivity(0);
  for (const e of events) a = foldActivity(a, e, 1);
  assert.ok(a);
});
