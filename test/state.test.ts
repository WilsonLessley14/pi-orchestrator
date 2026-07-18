import { test } from "node:test";
import assert from "node:assert/strict";
import { transition } from "../src/core/state.ts";
import type { RunState } from "../src/core/state.ts";
import { decide } from "../src/core/policy.ts";

test("happy path end-to-end across two checkpoints", () => {
  let s: RunState = { kind: "idle" };

  s = transition(s, { kind: "run_started", checkpointId: "1-first", nowMs: 0 });
  assert.deepEqual(s, { kind: "builder_running", checkpointId: "1-first", attempt: 1, startedAtMs: 0 });

  s = transition(s, { kind: "builder_claimed_done" });
  assert.deepEqual(s, { kind: "validating", checkpointId: "1-first", attempt: 1 });

  s = transition(s, {
    kind: "validation_passed",
    completed: ["1-first"],
    nextCheckpointId: "2-second",
    nowMs: 100,
  });
  assert.deepEqual(s, { kind: "builder_running", checkpointId: "2-second", attempt: 1, startedAtMs: 100 });

  s = transition(s, { kind: "builder_claimed_done" });
  assert.deepEqual(s, { kind: "validating", checkpointId: "2-second", attempt: 1 });

  s = transition(s, { kind: "validation_passed", completed: ["1-first", "2-second"], nowMs: 200 });
  assert.deepEqual(s, { kind: "done", completed: ["1-first", "2-second"] });
});

test("validation_failed moves to remediating, remediation_sent bumps attempt and re-runs the same checkpoint", () => {
  let s: RunState = { kind: "validating", checkpointId: "1-first", attempt: 1 };

  s = transition(s, { kind: "validation_failed" });
  assert.deepEqual(s, { kind: "remediating", checkpointId: "1-first", attempt: 1 });

  s = transition(s, { kind: "remediation_sent", nowMs: 50 });
  assert.deepEqual(s, { kind: "builder_running", checkpointId: "1-first", attempt: 2, startedAtMs: 50 });
});

test("builder_failed is a no-op at the state-machine level", () => {
  const s: RunState = { kind: "builder_running", checkpointId: "1-first", attempt: 1, startedAtMs: 0 };
  const next = transition(s, { kind: "builder_failed", reason: "tool_error" });
  assert.deepEqual(next, s);
});

test("gave_up ends the run from builder_running, validating, or remediating", () => {
  const states: RunState[] = [
    { kind: "builder_running", checkpointId: "x", attempt: 1, startedAtMs: 0 },
    { kind: "validating", checkpointId: "x", attempt: 1 },
    { kind: "remediating", checkpointId: "x", attempt: 2 },
  ];
  for (const s of states) {
    const next = transition(s, { kind: "gave_up", reason: "too many failures" });
    assert.deepEqual(next, { kind: "failed", checkpointId: "x", reason: "too many failures" });
  }
});

test("illegal transitions return the state unchanged", () => {
  const idle: RunState = { kind: "idle" };
  assert.deepEqual(transition(idle, { kind: "builder_claimed_done" }), idle);
  assert.deepEqual(transition(idle, { kind: "validation_failed" }), idle);
  assert.deepEqual(transition(idle, { kind: "gave_up", reason: "n/a" }), idle);

  const done: RunState = { kind: "done", completed: ["1-first"] };
  assert.deepEqual(transition(done, { kind: "run_started", checkpointId: "2-second", nowMs: 0 }), done);

  const failed: RunState = { kind: "failed", checkpointId: "1-first", reason: "gave up" };
  assert.deepEqual(transition(failed, { kind: "builder_claimed_done" }), failed);

  const running: RunState = { kind: "builder_running", checkpointId: "1-first", attempt: 1, startedAtMs: 0 };
  assert.deepEqual(transition(running, { kind: "run_started", checkpointId: "2-second", nowMs: 0 }), running);
  assert.deepEqual(transition(running, { kind: "validation_failed" }), running);
});

// --- policy.decide -----------------------------------------------------

test("policy: first tool_error nudges", () => {
  assert.deepEqual(decide("tool_error", 1), {
    kind: "nudge",
    message: "A previous attempt hit a tool_error. Continue the current checkpoint from where it left off.",
  });
});

test("policy: second tool_error respawns", () => {
  const d = decide("tool_error", 2);
  assert.equal(d.kind, "respawn");
});

test("policy: third+ tool_error gives up", () => {
  assert.equal(decide("tool_error", 3).kind, "give_up");
  assert.equal(decide("tool_error", 4).kind, "give_up");
});

test("policy: process_exit and timeout follow the same nudge -> respawn -> give_up ladder", () => {
  for (const kind of ["process_exit", "timeout"] as const) {
    assert.equal(decide(kind, 1).kind, "nudge");
    assert.equal(decide(kind, 2).kind, "respawn");
    assert.equal(decide(kind, 3).kind, "give_up");
  }
});

test("policy: validation_failed always escalates until the attempt cap", () => {
  assert.equal(decide("validation_failed", 1).kind, "escalate");
  assert.equal(decide("validation_failed", 2).kind, "escalate");
  assert.equal(decide("validation_failed", 3).kind, "give_up");
});

test("policy: give_up reason mentions the failure kind and attempt count", () => {
  const d = decide("validation_failed", 3);
  assert.equal(d.kind, "give_up");
  if (d.kind === "give_up") {
    assert.match(d.reason, /validation_failed/);
    assert.match(d.reason, /3/);
  }
});
