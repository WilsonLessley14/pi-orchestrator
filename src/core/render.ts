// Pure. Widget rendering — derived from the state machine on every
// transition, never separately maintained. Target layout: PLAN.md mock
// (✓ validated / ▶ active / · pending / ✗ failed, builder liveness footer).

import type { Checkpoint } from "./spec.ts";
import type { RunState } from "./state.ts";
import { renderActivity, renderActivityFixed, type BuilderActivity } from "./activity.ts";
import { layoutAllPanels, truncateVisible, LILAC, TEAL, YELLOW, type Panel } from "./panels.ts";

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

// Panel geometry is SECTION-DRIVEN: define each region's line count, and the
// panel/body heights are derived arithmetically. To resize a section, change
// its constant here — everything else follows.
const HEADER_LINES = 1; // "<label>: alive · turn N · ctx X%"
const TOOL_LOG_LINES = 6; // recent tool-call rows
const THINKING_LINES = 4; // thinking region rows
const DIVIDER_LINES = 1; // the "┄ thinking ┄" separator
const BORDER_LINES = 2; // top + bottom border

// Derived: body = header + tool log + divider + thinking; panel adds the border.
const BODY_HEIGHT = HEADER_LINES + TOOL_LOG_LINES + DIVIDER_LINES + THINKING_LINES;
export const PANEL_HEIGHT = BODY_HEIGHT + BORDER_LINES;
const ACTIVITY_HEIGHT = BODY_HEIGHT - HEADER_LINES; // tool log + divider + thinking

// An agent panel body at a fixed height: a header line, then the tool log, then
// a dedicated thinking region. Generic over builder/reviewer. contentWidth is
// the panel's inner width (for wrapping the thinking text).
function agentBody(
  label: string,
  info: BuilderInfo,
  nowMs: number,
  contentWidth: number,
  activity?: BuilderActivity,
): string[] {
  const parts = [`${label}: ${info.alive ? "alive" : "not running"}`];
  if (info.turn !== undefined) parts.push(`turn ${info.turn}`);
  if (info.contextPct !== undefined) parts.push(`ctx ${info.contextPct}%`);
  const header = [parts.join(" · ")];

  const body = activity
    ? renderActivityFixed(activity, nowMs, ACTIVITY_HEIGHT, contentWidth, THINKING_LINES)
    : Array<string>(ACTIVITY_HEIGHT).fill("");
  return [...header, ...body];
}

// Per-panel inner content width for N panels laid out across totalWidth (mirror
// of the layout math in panels.ts). Used to wrap the thinking text to fit.
function panelInnerWidth(totalWidth: number, n: number, gap = 3): number {
  const outer = Math.floor((totalWidth - gap * (n - 1)) / n);
  return Math.max(4, outer - 2);
}

// Pad (with blanks) or truncate a body to exactly `height` lines, so all panels
// share the fixed PANEL_HEIGHT.
function fitHeight(lines: string[], height: number): string[] {
  if (lines.length >= height) return lines.slice(0, height);
  return [...lines, ...Array<string>(height - lines.length).fill("")];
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
    ...agentBody("builder", builder, nowMs, 44, activity),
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
  // Inner width per panel (3 across when wide) so the thinking text wraps to
  // fit. When stacked, panels are full-width, but wrapping to the row width is
  // a safe lower bound (longer lines just don't fill the panel).
  const cw = panelInnerWidth(width, 3);

  const panels: Panel[] = [
    {
      title: "orchestrator",
      color: LILAC,
      active: orchActive,
      body: fitHeight(statusBody(m.state, m.checkpoints, m.outcomes, nowMs, m.orchestratorPct), BODY_HEIGHT),
    },
    {
      title: "builder",
      color: TEAL,
      active: m.activeRole === "builder",
      body: agentBody("builder", m.builder.info, nowMs, cw, m.builder.activity),
    },
    {
      title: "reviewer",
      color: YELLOW,
      active: m.activeRole === "reviewer",
      body: agentBody("reviewer", reviewer.info, nowMs, cw, reviewer.activity),
    },
  ];

  // Hard backstop: pi crashes the entire TUI if ANY rendered line exceeds the
  // terminal width. Body lines carry arbitrary streamed model text, so despite
  // per-line truncation upstream a measurement edge case must never spill over.
  // Clamp every emitted row to `width` — cheap insurance against a full crash.
  return layoutAllPanels(panels, width).map((row) => truncateVisible(row, width));
}
