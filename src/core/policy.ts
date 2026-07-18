// Pure. Failure policy: what to do when the builder misbehaves. The shell
// reports what happened; this decides the response. Thresholds per PLAN.md.
//
// tool_error / process_exit / timeout: attempt 1 -> nudge (cheap, no restart
// cost), attempt 2 -> respawn (resume from the persisted session file),
// attempt >= 3 -> give up. validation_failed always escalates to the
// orchestrator model (remediation is a judgment call, not a mechanical
// retry) until the attempt cap, after which it gives up.

const MAX_ATTEMPTS = 3;

export type FailureKind =
  | "tool_error"
  | "process_exit"
  | "timeout"
  | "validation_failed";

export type Decision =
  | { kind: "nudge"; message: string }
  | { kind: "respawn" }
  | { kind: "escalate"; summary: string }
  | { kind: "give_up"; reason: string };

export function decide(failure: FailureKind, attempt: number): Decision {
  if (attempt >= MAX_ATTEMPTS) {
    return { kind: "give_up", reason: `${failure} persisted after ${attempt} attempts` };
  }

  switch (failure) {
    case "validation_failed":
      return {
        kind: "escalate",
        summary: `Checkpoint validation failed (attempt ${attempt}). Review the builder's work against the checkpoint requirements and send remediation instructions.`,
      };

    case "tool_error":
    case "process_exit":
    case "timeout":
      if (attempt === 1) {
        return {
          kind: "nudge",
          message: `A previous attempt hit a ${failure}. Continue the current checkpoint from where it left off.`,
        };
      }
      return { kind: "respawn" };
  }
}
