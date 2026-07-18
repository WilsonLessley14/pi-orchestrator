// Pure. Run state machine. The shell executes transitions; it never decides
// them. Illegal transitions return the state unchanged — never throw.
//
// Happy path: idle -[run_started]-> builder_running -[builder_claimed_done]->
// validating -[validation_passed, more checkpoints]-> builder_running (next)
// -> ... -[validation_passed, no more checkpoints]-> done.
//
// Failure path: validating -[validation_failed]-> remediating
// -[remediation_sent]-> builder_running (same checkpoint, attempt+1).
// Any in-flight state -[gave_up]-> failed. Policy (policy.ts) decides *when*
// to fire gave_up vs. remediation_sent; this file only encodes what each
// event does to the state shape.

export type RunState =
  | { kind: "idle" }
  | { kind: "builder_running"; checkpointId: string; attempt: number; startedAtMs: number }
  | { kind: "validating"; checkpointId: string; attempt: number }
  | { kind: "remediating"; checkpointId: string; attempt: number }
  | { kind: "done"; completed: string[] }
  | { kind: "failed"; checkpointId: string; reason: string };

export type RunEvent =
  | { kind: "run_started"; checkpointId: string; nowMs: number }
  | { kind: "builder_claimed_done" }
  | { kind: "validation_passed"; completed: string[]; nextCheckpointId?: string; nowMs: number }
  | { kind: "validation_failed" }
  | { kind: "builder_failed"; reason: string }
  | { kind: "remediation_sent"; nowMs: number }
  | { kind: "gave_up"; reason: string };

export function transition(state: RunState, event: RunEvent): RunState {
  switch (event.kind) {
    case "run_started":
      if (state.kind !== "idle") return state;
      return { kind: "builder_running", checkpointId: event.checkpointId, attempt: 1, startedAtMs: event.nowMs };

    case "builder_claimed_done":
      if (state.kind !== "builder_running") return state;
      return { kind: "validating", checkpointId: state.checkpointId, attempt: state.attempt };

    case "validation_passed":
      if (state.kind !== "validating") return state;
      if (event.nextCheckpointId !== undefined) {
        return {
          kind: "builder_running",
          checkpointId: event.nextCheckpointId,
          attempt: 1,
          startedAtMs: event.nowMs,
        };
      }
      return { kind: "done", completed: event.completed };

    case "validation_failed":
      if (state.kind !== "validating") return state;
      return { kind: "remediating", checkpointId: state.checkpointId, attempt: state.attempt };

    case "remediation_sent":
      if (state.kind !== "remediating") return state;
      return {
        kind: "builder_running",
        checkpointId: state.checkpointId,
        attempt: state.attempt + 1,
        startedAtMs: event.nowMs,
      };

    case "builder_failed":
      // Retry/respawn/escalate decisions live in policy.ts and are driven by
      // the shell; the state machine itself does not change shape on a
      // recoverable failure. Only an explicit gave_up ends the run.
      return state;

    case "gave_up":
      if (state.kind !== "builder_running" && state.kind !== "validating" && state.kind !== "remediating") {
        return state;
      }
      return { kind: "failed", checkpointId: state.checkpointId, reason: event.reason };

    default:
      return state;
  }
}
