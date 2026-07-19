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

// --- N-panel widget: no rendered line may exceed the terminal width ---------
// pi crashes the whole TUI if any custom-component line is wider than the
// terminal ("Rendered line N exceeds terminal width"). Body lines carry
// arbitrary streamed model text, so this must hold even with wide (CJK/emoji)
// glyphs in the thinking region — the exact scenario that crashed a live run.
import { renderWidgetPanels, type WidgetModel } from "../src/core/render.ts";
import { visibleLen } from "../src/core/panels.ts";
import { emptyActivity, foldActivity } from "../src/core/activity.ts";

function modelWithThinking(thinking: string): WidgetModel {
  let activity = emptyActivity(0);
  activity = foldActivity(activity, { kind: "tool_execution_start", tool: "edit", args: { path: "src/core/id.rs" } }, 100);
  activity = foldActivity(activity, { kind: "message_update", text: "", thinking }, 200);
  return {
    state: { kind: "builder_running", checkpointId: "1-first", attempt: 1, startedAtMs: 0 },
    checkpoints: [cp("1-first"), cp("2-second")],
    outcomes: [{ id: "1-first", status: "active", attempts: 1 }],
    orchestratorPct: 72,
    activeRole: "builder",
    builder: { info: { alive: true, contextPct: 2 }, activity },
    reviewer: { info: { alive: false } },
  };
}

test("renderWidgetPanels never emits a line wider than the terminal (incl. wide chars)", () => {
  // Streamed reasoning peppered with CJK + emoji, like the crashing run.
  const m = modelWithThinking(
    "思考中… wiring `crate::core::types::{Column, Priority}` 🚀 now, then position.rs — 中文中文中文中文",
  );
  // Include 200 (the width that crashed) and a range around common sizes.
  for (const width of [200, 201, 160, 120, 100, 80, 76, 60, 40]) {
    const lines = renderWidgetPanels(m, 1000, width);
    for (const line of lines) {
      assert.ok(
        visibleLen(line) <= width,
        `width=${width}: line visibleLen ${visibleLen(line)} exceeds terminal (${JSON.stringify(line)})`,
      );
    }
  }
});

test("renderWidgetPanels stays within width for plain ASCII too (regression guard)", () => {
  const m = modelWithThinking("building the parser, adding tests for the id module and position math");
  for (const width of [200, 120, 80]) {
    const lines = renderWidgetPanels(m, 1000, width);
    for (const line of lines) assert.ok(visibleLen(line) <= width, `width=${width}: overflow`);
  }
});

test("renderWidgetPanels: the live crash scenario (✅ in reviewer thinking) stays within width", () => {
  // Reproduces the 201>200 crash: reviewer reasoning full of U+2705 ✅, three
  // panels across, terminal width 200. Before the emoji-width fix this produced
  // a 201-column row and crashed pi. Uses the ground-truth visibleLen.
  let rev = emptyActivity(0);
  rev = foldActivity(rev, { kind: "tool_execution_start", tool: "bash", args: {} }, 100);
  rev = foldActivity(
    rev,
    {
      kind: "message_update",
      text: "",
      thinking:
        "`_migrations` table tracks applied migrations **Operations (ops.rs):** - ✅ `init_board` — seeds 4 default columns (Backlog/Todo/Doing/Done) and 3 priorities (low/medium/high) - ✅ `list_boards` - ✅ `rename_board` - ✅ `add_task`",
    },
    200,
  );
  const m: WidgetModel = {
    state: { kind: "failed", checkpointId: "core", reason: "x" } as unknown as RunState,
    checkpoints: [cp("core"), cp("shell"), cp("cli")],
    outcomes: [
      { id: "core", status: "failed", attempts: 3 },
      { id: "shell", status: "failed", attempts: 3 },
    ],
    orchestratorPct: 43,
    activeRole: "reviewer",
    builder: { info: { alive: false, contextPct: 0 }, activity: emptyActivity(0) },
    reviewer: { info: { alive: true, contextPct: 0 }, activity: rev },
  };
  for (const width of [200, 201, 199, 120]) {
    for (const line of renderWidgetPanels(m, 5000, width)) {
      assert.ok(visibleLen(line) <= width, `w=${width}: line ${visibleLen(line)} > ${width}: ${JSON.stringify(line)}`);
    }
  }
});
