// Pure. Widget rendering — derived from the state machine on every
// transition, never separately maintained. Target layout: PLAN.md mock
// (✓ validated / ▶ active / · pending / ✗ failed, builder liveness footer).

import type { Checkpoint } from "./spec.ts";
import type { RunState } from "./state.ts";
import { renderActivity, type BuilderActivity } from "./activity.ts";
import { layoutAllPanels, LILAC, TEAL, YELLOW, type Panel } from "./panels.ts";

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

// The checkpoint list — the body of the "orchestrator" panel. orchestratorPct
// is the orchestrator's own context usage (from pi's getContextUsage), shown as
// a footer line when known.
function statusBody(
  state: RunState,
  checkpoints: Checkpoint[],
  outcomes: CheckpointOutcome[],
  nowMs: number,
  orchestratorPct?: number,
): string[] {
  const outcomeById = new Map(outcomes.map((o) => [o.id, o]));
  const lines: string[] = [];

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

  if (orchestratorPct !== undefined) {
    lines.push(`ctx ${orchestratorPct}%`);
  }
  return lines;
}

// An agent panel body: a "<label>: alive · turn N · ctx X%" line + live
// activity (rolling tool log + streamed text). Generic over builder/reviewer.
function agentBody(label: string, info: BuilderInfo, nowMs: number, activity?: BuilderActivity): string[] {
  const parts = [`${label}: ${info.alive ? "alive" : "not running"}`];
  if (info.turn !== undefined) parts.push(`turn ${info.turn}`);
  if (info.contextPct !== undefined) parts.push(`ctx ${info.contextPct}%`);
  const lines = [parts.join(" · ")];
  if (info.alive && activity) {
    lines.push(...renderActivity(activity, nowMs));
  }
  return lines;
}

// One agent's live data for the widget.
export interface AgentPanelModel {
  info: BuilderInfo;
  activity?: BuilderActivity;
}

// Everything the three-panel widget renders. Optional reviewer — omitted until
// a reviewer_run has happened, so early runs still show just orchestrator +
// builder.
export interface WidgetModel {
  state: RunState;
  checkpoints: Checkpoint[];
  outcomes: CheckpointOutcome[];
  orchestratorPct?: number;
  builder: AgentPanelModel;
  reviewer?: AgentPanelModel;
  /** Which agent is currently running (drives active/dimmed). null = between
   * runs (orchestrator is "active"). */
  activeRole: "builder" | "reviewer" | null;
}

// Flat single-widget rendering (legacy plain-string path / fallback).
export function renderWidget(
  state: RunState,
  checkpoints: Checkpoint[],
  outcomes: CheckpointOutcome[],
  builder: BuilderInfo,
  nowMs: number,
  activity?: BuilderActivity,
): string[] {
  return [
    "orchestrator",
    ...statusBody(state, checkpoints, outcomes, nowMs),
    "",
    ...agentBody("builder", builder, nowMs, activity),
  ];
}

// N-panel rendering: orchestrator (lilac) | builder (teal) | reviewer (yellow),
// laid out for the terminal width. The non-active agents' panels are dimmed so
// it's obvious who is live. All three panels ALWAYS render — the builder and
// reviewer show "not running" (dimmed) until they've run, so the full pipeline
// is visible from the start.
export function renderWidgetPanels(m: WidgetModel, nowMs: number, width: number): string[] {
  // Exactly one agent is active at a time. The orchestrator panel is "active"
  // when no agent is running (it's routing/deciding).
  const orchActive = m.activeRole === null;
  // The reviewer may not have a slot yet; show a placeholder "not running".
  const reviewer = m.reviewer ?? { info: { alive: false } };

  const panels: Panel[] = [
    {
      title: "orchestrator",
      color: LILAC,
      active: orchActive,
      body: statusBody(m.state, m.checkpoints, m.outcomes, nowMs, m.orchestratorPct),
    },
    {
      title: "builder",
      color: TEAL,
      active: m.activeRole === "builder",
      body: agentBody("builder", m.builder.info, nowMs, m.builder.activity),
    },
    {
      title: "reviewer",
      color: YELLOW,
      active: m.activeRole === "reviewer",
      body: agentBody("reviewer", reviewer.info, nowMs, reviewer.activity),
    },
  ];

  return layoutAllPanels(panels, width);
}
