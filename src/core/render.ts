// Pure. Widget rendering — derived from the state machine on every
// transition, never separately maintained. Target layout: PLAN.md mock
// (✓ validated / ▶ active / · pending / ✗ failed, builder liveness footer).

import type { Checkpoint } from "./spec.ts";
import type { RunState } from "./state.ts";
import { renderActivity, type BuilderActivity } from "./activity.ts";

export interface CheckpointOutcome {
  id: string;
  status: "pending" | "active" | "validated" | "failed";
  attempts: number;
}

export interface BuilderInfo {
  alive: boolean;
  turn?: number;
  contextPct?: number;
}

const MARKERS: Record<CheckpointOutcome["status"], string> = {
  validated: "✓",
  active: "▶",
  pending: "·",
  failed: "✗",
};

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

function stateLabel(state: RunState): string {
  switch (state.kind) {
    case "idle":
      return "IDLE";
    case "builder_running":
      return "BUILDER_RUNNING";
    case "validating":
      return "VALIDATING";
    case "remediating":
      return "REMEDIATING";
    case "done":
      return "DONE";
    case "failed":
      return "FAILED";
  }
}

export function renderWidget(
  state: RunState,
  checkpoints: Checkpoint[],
  outcomes: CheckpointOutcome[],
  builder: BuilderInfo,
  nowMs: number,
  activity?: BuilderActivity,
): string[] {
  const outcomeById = new Map(outcomes.map((o) => [o.id, o]));
  const lines: string[] = ["orchestrator"];

  for (const cp of checkpoints) {
    const outcome = outcomeById.get(cp.id) ?? { id: cp.id, status: "pending" as const, attempts: 0 };
    const marker = MARKERS[outcome.status];

    let detail = "";
    if (outcome.status === "active") {
      const elapsed =
        "startedAtMs" in state && state.checkpointId === cp.id ? formatElapsed(nowMs - state.startedAtMs) : "";
      detail = `${stateLabel(state)}${elapsed ? "  " + elapsed : ""}`;
    } else if (outcome.status === "validated") {
      detail = `validated (${outcome.attempts} attempt${outcome.attempts === 1 ? "" : "s"})`;
    } else if (outcome.status === "failed") {
      detail = `failed (${outcome.attempts} attempt${outcome.attempts === 1 ? "" : "s"})`;
    }

    lines.push(detail ? `${marker} ${cp.id}  ${detail}` : `${marker} ${cp.id}`);
  }

  lines.push("");

  const parts = [`builder: ${builder.alive ? "alive" : "not running"}`];
  if (builder.turn !== undefined) parts.push(`turn ${builder.turn}`);
  if (builder.contextPct !== undefined) parts.push(`ctx ${builder.contextPct}%`);
  lines.push(parts.join(" · "));

  // Live activity: current tool/file + a tail of the builder's streamed reply,
  // shown only while the builder is running and has done something.
  if (builder.alive && activity) {
    lines.push(...renderActivity(activity, nowMs));
  }

  return lines;
}
