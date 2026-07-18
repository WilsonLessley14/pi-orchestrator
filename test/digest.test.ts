import { test } from "node:test";
import assert from "node:assert/strict";
import { digest } from "../src/core/digest.ts";
import type { BuilderEvent } from "../src/core/rpc.ts";

const happyPath: BuilderEvent[] = [
  { kind: "agent_start" },
  { kind: "tool_execution_start", tool: "write_file", args: { path: "src/core/retry.ts" } },
  { kind: "tool_execution_end", tool: "write_file", isError: false },
  { kind: "tool_execution_start", tool: "bash", args: { cmd: "node --test" } },
  { kind: "tool_execution_end", tool: "bash", isError: false },
  { kind: "message_update", text: "Implemented retry logic and ", thinking: "" },
  { kind: "message_update", text: "all tests pass.", thinking: "" },
  { kind: "agent_end", willRetry: false },
];

test("is deterministic: same events in, same string out", () => {
  const a = digest(happyPath);
  const b = digest(happyPath);
  assert.equal(a, b);
});

test("summarizes tool invocation counts", () => {
  const out = digest(happyPath);
  assert.match(out, /bash \(1\)/);
  assert.match(out, /write_file \(1\)/);
});

test("lists files touched, derived from tool args", () => {
  const out = digest(happyPath);
  assert.match(out, /Files touched:.*src\/core\/retry\.ts/);
});

test("includes the concatenated final assistant message", () => {
  const out = digest(happyPath);
  assert.match(out, /Implemented retry logic and all tests pass\./);
});

test("truncates the final message to the given budget", () => {
  const events: BuilderEvent[] = [{ kind: "message_update", text: "x".repeat(1000), thinking: "" }];
  const out = digest(events, 50);
  assert.match(out, /Final message: x{50}…/);
});

test("reports success/failure split per tool", () => {
  const events: BuilderEvent[] = [
    { kind: "tool_execution_start", tool: "bash", args: { cmd: "one" } },
    { kind: "tool_execution_end", tool: "bash", isError: true },
    { kind: "tool_execution_start", tool: "bash", args: { cmd: "two" } },
    { kind: "tool_execution_end", tool: "bash", isError: false },
  ];
  const out = digest(events);
  assert.match(out, /bash \(1 ok, 1 failed\)/);
});

test("collects extension_error messages", () => {
  const events: BuilderEvent[] = [
    { kind: "extension_error", message: "broken tool call" },
    { kind: "agent_end", willRetry: false },
  ];
  const out = digest(events);
  assert.match(out, /Errors:.*broken tool call/);
});

test("derives a touched file from a tool_execution_end result", () => {
  // write/edit report the path in their result even when we didn't see it in
  // start args — the digest should surface it as a touched file.
  const events: BuilderEvent[] = [
    { kind: "tool_execution_start", tool: "write", args: {} },
    { kind: "tool_execution_end", tool: "write", isError: false, result: { path: "src/shell/db.rs" } },
    { kind: "agent_end", willRetry: false },
  ];
  const out = digest(events);
  assert.match(out, /Files touched:.*src\/shell\/db\.rs/);
});

test("handles an empty event stream", () => {
  const out = digest([]);
  assert.match(out, /Tools: none invoked/);
  assert.match(out, /no agent_end observed/);
});

test("notes when agent_end was never observed", () => {
  const events: BuilderEvent[] = [{ kind: "tool_execution_start", tool: "bash", args: {} }];
  const out = digest(events);
  assert.match(out, /no agent_end observed/);
});

test("file paths are deduplicated and sorted", () => {
  const events: BuilderEvent[] = [
    { kind: "tool_execution_start", tool: "write_file", args: { path: "b.ts" } },
    { kind: "tool_execution_start", tool: "write_file", args: { path: "a.ts" } },
    { kind: "tool_execution_start", tool: "write_file", args: { path: "b.ts" } },
  ];
  const out = digest(events);
  const line = out.split("\n").find((l) => l.startsWith("Files touched:"));
  assert.equal(line, "Files touched: a.ts, b.ts");
});
