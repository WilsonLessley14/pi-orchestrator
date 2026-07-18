import { test } from "node:test";
import assert from "node:assert/strict";
import { renderWidget, type CheckpointOutcome, type BuilderInfo } from "../src/core/render.ts";
import type { Checkpoint } from "../src/core/spec.ts";
import type { RunState } from "../src/core/state.ts";

function cp(id: string, goal = "do the thing"): Checkpoint {
  return { id, goal, requirements: "- req", validation: ["true"] };
}

test("renders pending, active, validated, and failed markers", () => {
  const checkpoints = [cp("1-first"), cp("2-second"), cp("3-third"), cp("4-fourth")];
  const outcomes: CheckpointOutcome[] = [
    { id: "1-first", status: "validated", attempts: 2 },
    { id: "2-second", status: "active", attempts: 1 },
    { id: "3-third", status: "pending", attempts: 0 },
    { id: "4-fourth", status: "failed", attempts: 3 },
  ];
  const state: RunState = { kind: "builder_running", checkpointId: "2-second", attempt: 1, startedAtMs: 0 };
  const builder: BuilderInfo = { alive: true, turn: 4, contextPct: 41 };

  const lines = renderWidget(state, checkpoints, outcomes, builder, 3 * 60 * 1000 + 12 * 1000);

  assert.match(lines[0], /orchestrator/);
  assert.match(lines[1], /^✓ 1-first\s+validated \(2 attempts\)/);
  assert.match(lines[2], /^▶ 2-second\s+BUILDER_RUNNING\s+3m12s/);
  assert.match(lines[3], /^· 3-third$/);
  assert.match(lines[4], /^✗ 4-fourth\s+failed \(3 attempts\)/);
});

test("footer shows builder liveness, turn, and context usage", () => {
  const checkpoints = [cp("1-first")];
  const outcomes: CheckpointOutcome[] = [{ id: "1-first", status: "active", attempts: 1 }];
  const state: RunState = { kind: "builder_running", checkpointId: "1-first", attempt: 1, startedAtMs: 0 };
  const builder: BuilderInfo = { alive: true, turn: 2, contextPct: 55 };

  const lines = renderWidget(state, checkpoints, outcomes, builder, 0);
  const footer = lines.find((l) => l.includes("builder:"))!;
  assert.match(footer, /builder: alive/);
  assert.match(footer, /turn 2/);
  assert.match(footer, /ctx 55%/);
});

test("footer shows not running when builder is dead, omits turn/ctx", () => {
  const checkpoints = [cp("1-first")];
  const outcomes: CheckpointOutcome[] = [];
  const state: RunState = { kind: "idle" };
  const builder: BuilderInfo = { alive: false };

  const lines = renderWidget(state, checkpoints, outcomes, builder, 0);
  const footer = lines.find((l) => l.includes("builder:"))!;
  assert.match(footer, /builder: not running/);
  assert.doesNotMatch(footer, /turn/);
  assert.doesNotMatch(footer, /ctx/);
});

test("checkpoints with no recorded outcome render as pending", () => {
  const checkpoints = [cp("1-first"), cp("2-second")];
  const lines = renderWidget({ kind: "idle" }, checkpoints, [], { alive: false }, 0);
  assert.match(lines[1], /^· 1-first$/);
  assert.match(lines[2], /^· 2-second$/);
});

test("is a pure function of its inputs: same args produce identical output", () => {
  const checkpoints = [cp("1-first")];
  const outcomes: CheckpointOutcome[] = [{ id: "1-first", status: "active", attempts: 1 }];
  const state: RunState = { kind: "builder_running", checkpointId: "1-first", attempt: 1, startedAtMs: 1000 };
  const builder: BuilderInfo = { alive: true, turn: 1, contextPct: 10 };

  const a = renderWidget(state, checkpoints, outcomes, builder, 5000);
  const b = renderWidget(state, checkpoints, outcomes, builder, 5000);
  assert.deepEqual(a, b);
});
