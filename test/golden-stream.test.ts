import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseEventLine, splitLines, type BuilderEvent } from "../src/core/rpc.ts";
import { digest } from "../src/core/digest.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const golden = readFileSync(join(__dirname, "fixtures", "golden-rpc-stream.jsonl"), "utf8");

// Behavioral backstop for the codec: the pinned types verify field SHAPE at
// compile time; this verifies our parsing BEHAVIOR against a realistic
// `pi --mode rpc` transcript (a full turn with an overflow compaction + retry).
// If pi's wire format drifts, this catches it even where types can't.

function parseAll(raw: string): BuilderEvent[] {
  return splitLines(raw)
    .map(parseEventLine)
    .filter((e): e is BuilderEvent => e !== null);
}

test("golden stream parses into the expected internal event sequence", () => {
  const events = parseAll(golden);
  const kinds = events.map((e) => e.kind);

  // Two runs (agent_start x2), ending in agent_settled.
  assert.equal(kinds.filter((k) => k === "agent_start").length, 2);
  assert.equal(events.at(-1)!.kind, "agent_settled");

  // agent_end appears twice: first willRetry:true (compaction), then false.
  const ends = events.filter((e) => e.kind === "agent_end") as Extract<BuilderEvent, { kind: "agent_end" }>[];
  assert.equal(ends.length, 2);
  assert.equal(ends[0].willRetry, true);
  assert.equal(ends[1].willRetry, false);
});

test("golden stream: tool calls are captured with toolName (not dropped)", () => {
  const events = parseAll(golden);
  const tools = events.filter((e) => e.kind === "tool_execution_start") as Extract<
    BuilderEvent,
    { kind: "tool_execution_start" }
  >[];
  assert.deepEqual(
    tools.map((t) => t.tool),
    ["read", "write", "bash", "bash"],
  );
});

test("golden stream: only text_delta becomes message text (thinking ignored)", () => {
  const events = parseAll(golden);
  const text = events
    .filter((e): e is Extract<BuilderEvent, { kind: "message_update" }> => e.kind === "message_update")
    .map((e) => e.text)
    .join("");
  // thinking_delta ("let me read the cargo manifest first") must NOT appear.
  assert.doesNotMatch(text, /cargo manifest first/);
  assert.match(text, /Reading the project layout/);
  assert.match(text, /All tests pass/);
});

test("golden stream: turn_start/end and compaction_* are ignored (not tracked)", () => {
  const events = parseAll(golden);
  const kinds = new Set(events.map((e) => e.kind));
  assert.ok(!kinds.has("turn_start" as BuilderEvent["kind"]));
  assert.ok(!kinds.has("compaction_start" as BuilderEvent["kind"]));
});

test("golden stream digests cleanly: tools counted, files + retry-run tools present", () => {
  const events = parseAll(golden);
  const out = digest(events);
  assert.match(out, /read \(1\)/);
  assert.match(out, /write \(1\)/);
  assert.match(out, /bash \(2\)/); // one from each run — proves we didn't stop at the first agent_end
  assert.match(out, /Files touched:.*Cargo\.toml/);
  assert.match(out, /Files touched:.*src\/core\/mod\.rs/);
});
