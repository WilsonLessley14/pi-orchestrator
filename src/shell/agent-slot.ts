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

// Env var set on worker child processes (builder, reviewer) so the extension —
// which auto-loads in EVERY pi process, including the workers — can tell it's
// running inside a worker and skip orchestrator-only wiring. Critically, the
// bash-guard (read-only bash) is an ORCHESTRATOR policy: a builder MUST be able
// to run `cargo build` / `just lint` to verify its own work. Registered blindly
// in a worker, the guard blocked the builder's build commands, so it edited
// blind and — unable to explain why bash was "restricted" — started reasoning
// about the orchestration workflow itself (the "builder talks like the
// orchestrator" symptom). Workers set this; the extension checks it.
export const WORKER_ENV_FLAG = "PI_ORCHESTRATOR_WORKER";

// Spawn-time env for a worker child: inherits the parent env plus the worker
// marker. Used as the `env` when spawning builder/reviewer processes.
export function workerEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, [WORKER_ENV_FLAG]: "1" };
}

// True when THIS process is a worker child (builder/reviewer), i.e. the marker
// is set. The orchestrator process does not set it, so it reads false there.
export function isWorkerProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[WORKER_ENV_FLAG] === "1";
}

// Per-role thinking level. A worker runs at its env override
// (PI_THINKING_BUILDER / PI_THINKING_REVIEWER) or else at the orchestrator's
// own level, so a run with no overrides thinks the same in every role. Explicit
// on every spawn: a worker left to pi's default would get "medium" silently.
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function thinkingEnvVar(role: AgentRole): string {
  return `PI_THINKING_${role.toUpperCase()}`;
}

export function workerThinking(
  role: AgentRole,
  orchestratorLevel: ThinkingLevel,
  env: NodeJS.ProcessEnv = process.env,
): ThinkingLevel {
  const raw = env[thinkingEnvVar(role)]?.trim();
  if (!raw) return orchestratorLevel;
  if (!(THINKING_LEVELS as readonly string[]).includes(raw)) {
    throw new Error(`${thinkingEnvVar(role)}=${raw} is not a thinking level (${THINKING_LEVELS.join(", ")})`);
  }
  return raw as ThinkingLevel;
}

export function thinkingArgs(level: ThinkingLevel): string[] {
  return ["--thinking", level];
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
