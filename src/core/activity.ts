// Pure. Folds the builder's live event stream into a small snapshot of what
// the builder is doing *right now* — the current tool/file and a short tail of
// its streaming text — so the shell can surface it in the TUI widget during a
// run (not just as a post-hoc digest). Deterministic: same events + clock in,
// same snapshot out.

import type { BuilderEvent } from "./rpc.ts";

export interface BuilderActivity {
  /** Most recent tool the builder invoked this turn, if any. */
  lastTool?: string;
  /** File path from that tool's args, if it named one. */
  lastFile?: string;
  /** Rolling tail of the builder's streamed reply text (not thinking). */
  textTail: string;
  /** Monotonic ms of the last event we folded — powers the "Ns ago" heartbeat. */
  lastEventAtMs: number;
}

const FILE_ARG_KEYS = ["path", "file_path", "filePath", "file"];

function extractFilePath(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const rec = args as Record<string, unknown>;
  for (const key of FILE_ARG_KEYS) {
    const v = rec[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

export function emptyActivity(nowMs: number): BuilderActivity {
  return { textTail: "", lastEventAtMs: nowMs };
}

// Fold one event into the activity snapshot. Pure — returns a new object,
// never mutates. `tailBudget` caps textTail so a long turn can't grow it
// unbounded (the widget only shows the last few lines anyway).
export function foldActivity(
  prev: BuilderActivity,
  event: BuilderEvent,
  nowMs: number,
  tailBudget = 600,
): BuilderActivity {
  const next: BuilderActivity = { ...prev, lastEventAtMs: nowMs };

  switch (event.kind) {
    case "tool_execution_start": {
      next.lastTool = event.tool;
      const file = extractFilePath(event.args);
      next.lastFile = file; // undefined clears when a tool has no file arg
      break;
    }
    case "message_update": {
      // rpc.ts already restricts message_update text to text_delta (reply,
      // not thinking), so this tail is the builder's actual output.
      if (event.text) {
        const combined = prev.textTail + event.text;
        next.textTail = combined.length > tailBudget ? combined.slice(-tailBudget) : combined;
      }
      break;
    }
    case "agent_start":
      // New turn: reset the text tail but keep lastTool/lastFile until the
      // builder does something, so the widget isn't blank at turn start.
      next.textTail = "";
      break;
    default:
      break;
  }

  return next;
}

// Render the activity into widget lines (pure). Returns [] when there's
// nothing to show yet, so the caller can omit the section entirely.
export function renderActivity(
  activity: BuilderActivity,
  nowMs: number,
  tailLines = 3,
  tailWidth = 44,
): string[] {
  const lines: string[] = [];

  if (activity.lastTool) {
    const target = activity.lastFile ? ` ${activity.lastFile}` : "";
    const ago = Math.max(0, Math.floor((nowMs - activity.lastEventAtMs) / 1000));
    lines.push(`  ▶ ${activity.lastTool}${target}  (${ago}s ago)`);
  }

  const tail = activity.textTail.trim();
  if (tail) {
    // Wrap the tail to tailWidth and show the last `tailLines` lines — the
    // "what's it saying right now" view, quote-styled.
    const wrapped = wrap(tail, tailWidth).slice(-tailLines);
    for (const w of wrapped) lines.push(`  ${w}`);
  }

  return lines;
}

// Minimal greedy word-wrap. Pure, no deps.
function wrap(text: string, width: number): string[] {
  const words = text.replace(/\s+/g, " ").split(" ");
  const out: string[] = [];
  let cur = "";
  for (const word of words) {
    if (cur === "") {
      cur = word;
    } else if ((cur + " " + word).length <= width) {
      cur += " " + word;
    } else {
      out.push(cur);
      cur = word;
    }
  }
  if (cur) out.push(cur);
  return out;
}
