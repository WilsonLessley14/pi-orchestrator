import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyActivity, foldActivity, renderActivity } from "../src/core/activity.ts";
import type { BuilderEvent } from "../src/core/rpc.ts";

test("emptyActivity starts blank with the given clock", () => {
  const a = emptyActivity(1000);
  assert.equal(a.textTail, "");
  assert.equal(a.lastEventAtMs, 1000);
  assert.equal(a.lastTool, undefined);
});

test("tool_execution_start records tool + file from args", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "write", args: { path: "src/db.rs" } }, 100);
  assert.equal(a.lastTool, "write");
  assert.equal(a.lastFile, "src/db.rs");
  assert.equal(a.lastEventAtMs, 100);
});

test("a tool with no file arg clears lastFile", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "write", args: { path: "a.rs" } }, 10);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "bash", args: { cmd: "ls" } }, 20);
  assert.equal(a.lastTool, "bash");
  assert.equal(a.lastFile, undefined);
});

test("message_update text accumulates into the tail", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "message_update", text: "wiring the " }, 10);
  a = foldActivity(a, { kind: "message_update", text: "config loader" }, 20);
  assert.equal(a.textTail, "wiring the config loader");
});

test("text tail is capped to the budget (keeps the most recent)", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "message_update", text: "x".repeat(1000) }, 10, 50);
  a = foldActivity(a, { kind: "message_update", text: "TAILEND" }, 20, 50);
  assert.equal(a.textTail.length, 50);
  assert.ok(a.textTail.endsWith("TAILEND"));
});

test("agent_start resets the text tail but keeps last tool/file", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "write", args: { path: "a.rs" } }, 10);
  a = foldActivity(a, { kind: "message_update", text: "some reply" }, 20);
  a = foldActivity(a, { kind: "agent_start" }, 30);
  assert.equal(a.textTail, "");
  assert.equal(a.lastTool, "write"); // kept so the widget isn't blank at turn start
});

test("foldActivity is pure — does not mutate its input", () => {
  const a = emptyActivity(0);
  const b = foldActivity(a, { kind: "message_update", text: "hi" }, 10);
  assert.equal(a.textTail, "");
  assert.notEqual(a, b);
});

test("renderActivity shows the current tool with a heartbeat age", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "write", args: { path: "src/db.rs" } }, 1000);
  const lines = renderActivity(a, 4000); // 3s later
  assert.ok(lines.some((l) => l.includes("write") && l.includes("src/db.rs") && l.includes("3s ago")));
});

test("renderActivity wraps and tails the streamed text", () => {
  let a = emptyActivity(0);
  const long = "now wiring the config loader so that ops.rs can resolve the db path from the environment";
  a = foldActivity(a, { kind: "message_update", text: long }, 10);
  const lines = renderActivity(a, 20, 3, 30);
  const textLines = lines.filter((l) => !l.includes("s ago)"));
  assert.ok(textLines.length > 0 && textLines.length <= 3);
  assert.ok(textLines.every((l) => l.length <= 32)); // 30 + "  " indent
});

test("renderActivity returns nothing when there's no activity yet", () => {
  const a = emptyActivity(0);
  assert.deepEqual(renderActivity(a, 0), []);
});

test("renderActivity is deterministic", () => {
  let a = emptyActivity(0);
  a = foldActivity(a, { kind: "tool_execution_start", tool: "bash", args: {} }, 100);
  a = foldActivity(a, { kind: "message_update", text: "done" }, 200);
  assert.deepEqual(renderActivity(a, 300), renderActivity(a, 300));
});

// Sanity: the fold handles every event kind without throwing.
test("foldActivity tolerates all event kinds", () => {
  const events: BuilderEvent[] = [
    { kind: "agent_start" },
    { kind: "agent_end" },
    { kind: "tool_execution_start", tool: "t", args: {} },
    { kind: "tool_execution_end", tool: "t", isError: false },
    { kind: "message_update", text: "x" },
    { kind: "extension_error", message: "e" },
    { kind: "response", id: "1", command: "get_state", success: true },
  ];
  let a = emptyActivity(0);
  for (const e of events) a = foldActivity(a, e, 1);
  assert.ok(a); // no throw
});
