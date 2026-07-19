// An "agent slot": one supervised pi agent (builder or reviewer — same
// abstraction, per the reviewer plan) plus its live UI/telemetry state. The
// RunContext holds a set of these keyed by role, and tracks which one is
// currently active (executing a *_run tool). Making agents uniform here is what
// lets the reviewer "slot in" without new machinery: the widget, /inspect, and
// activity tracking all operate on an AgentSlot, not on "the builder".

import type { BuilderHandle } from "./builder.ts";
import { emptyActivity, type BuilderActivity } from "../core/activity.ts";

// The agent roles. Builder exists today; reviewer is planned. Kept as a string
// union (not an enum) for erasable-syntax compatibility.
export type AgentRole = "builder" | "reviewer";

// Worker agents (builder, reviewer) auto-discover the pi-orchestrator extension
// like any pi session, so without this they'd get the orchestrator's control
// tools and could spawn agents — a reviewer was observed calling reviewer_run,
// recursively spawning reviewers (a process leak + role violation). We DENY
// exactly those tools on workers (skills/extensions/other tools stay enabled).
// Passed to pi as `--exclude-tools <csv>`.
export const WORKER_EXCLUDED_TOOLS = [
  "spec_load",
  "builder_run",
  "builder_message",
  "builder_status",
  "builder_kill",
  "reviewer_run",
];

// The pi args that deny the agent-spawning tools on a worker child.
export function workerExcludeArgs(): string[] {
  return ["--exclude-tools", WORKER_EXCLUDED_TOOLS.join(",")];
}

export interface AgentSlot {
  role: AgentRole;
  handle: BuilderHandle;
  /** Rolling activity (tool log + streamed text + last input tokens). */
  activity: BuilderActivity;
  /** Model context window, cached from get_state (stable during a run) so the
   * fast live-paint path can compute ctx % without an async get_state. */
  contextWindow?: number;
  /** Set when a human /inspect interrupts THIS agent, so the *_run that
   * unblocks can report it. Read-and-cleared by the tool. */
  interrupted: boolean;
}

export function makeSlot(role: AgentRole, handle: BuilderHandle): AgentSlot {
  return { role, handle, activity: emptyActivity(Date.now()), interrupted: false };
}
