// Pure. Extract the reviewer's PASS/FAIL verdict from its event stream. The
// reviewer is asked to end with a clear PASS or FAIL, but small local models
// often reason entirely in THINKING and never emit a final text reply — so the
// verdict can be in text, in thinking, or (worst case) absent. We scan both.
// When absent, the shell forces a follow-up; this function only decides what's
// present.

import type { BuilderEvent } from "./rpc.ts";

export interface Verdict {
  /** "PASS" | "FAIL" | null (no clear verdict found). */
  result: "PASS" | "FAIL" | null;
  /** The reply text the model produced (may be empty if it only thought). */
  text: string;
  /** The thinking text (fallback source for the verdict / findings). */
  thinking: string;
}

// Concatenate reply text and thinking from the event stream.
function collect(events: BuilderEvent[]): { text: string; thinking: string } {
  let text = "";
  let thinking = "";
  for (const e of events) {
    if (e.kind === "message_update") {
      text += e.text;
      thinking += e.thinking;
    }
  }
  return { text: text.trim(), thinking: thinking.trim() };
}

// Decide PASS/FAIL from a blob of text. FAIL wins ties (a mention of FAIL is a
// stronger signal than PASS — a reviewer that says "not a PASS, it's a FAIL"
// should be read as FAIL). Requires a word-boundary match so "passing" /
// "compass" don't false-trigger.
function readSignal(s: string): "PASS" | "FAIL" | null {
  const hasFail = /\bFAIL\b/i.test(s);
  const hasPass = /\bPASS\b/i.test(s);
  if (hasFail) return "FAIL";
  if (hasPass) return "PASS";
  return null;
}

export function extractVerdict(events: BuilderEvent[]): Verdict {
  const { text, thinking } = collect(events);
  // Prefer the reply text; fall back to thinking (where local models often
  // leave the verdict).
  const result = readSignal(text) ?? readSignal(thinking);
  return { result, text, thinking };
}
