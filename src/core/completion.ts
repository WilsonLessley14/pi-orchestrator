// Pure. Decide whether the builder *claims* it finished the checkpoint.
//
// The builder ends a turn with pi's agent_settled whenever the model yields —
// which is NOT the same as "the checkpoint is complete". Small local models
// routinely settle mid-work: after a thought, after a tool error, after a
// partial plan. If we treat the first turn-end as done, we hand a half-built
// tree to the reviewer. So the builder is told to end with a "DONE" sentinel
// once (and only once) every requirement is implemented; this function reports
// whether that sentinel is present in the turn's output.
//
// This is only the *claim*. The shell still runs the validation commands as an
// objective backstop before accepting the checkpoint — a model can (and does)
// say DONE while the build is broken. See runValidation in the shell.

import type { BuilderEvent } from "./rpc.ts";

// Concatenate reply text and thinking from the event stream (same shape the
// verdict extractor uses — the sentinel may land in either).
function collect(events: BuilderEvent[]): { text: string; thinking: string } {
  let text = "";
  let thinking = "";
  for (const e of events) {
    if (e.kind === "message_update") {
      text += e.text;
      thinking += e.thinking;
    }
  }
  return { text, thinking };
}

// Word-boundary match so "abandoned" / "done-ish" prose doesn't false-trigger,
// mirroring verdict.ts's PASS/FAIL matching. We accept the sentinel in the
// reply text OR thinking, because local models often close out in thinking.
function hasSentinel(s: string): boolean {
  return /\bDONE\b/.test(s);
}

// True iff the builder signalled completion this turn. Prefer the reply text
// but fall back to thinking (where local models often leave the sentinel).
export function builderClaimedDone(events: BuilderEvent[]): boolean {
  const { text, thinking } = collect(events);
  return hasSentinel(text) || hasSentinel(thinking);
}
