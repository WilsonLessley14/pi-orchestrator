// Pure. Folds the builder's live event stream into a rolling snapshot of what
// it's been doing — the last few tool invocations (each with its own
// timestamp) plus a short tail of its streamed reply text — so the shell can
// surface a live "peek" in the TUI widget during a run, not just a post-hoc
// digest. Deterministic: same events + clock in, same snapshot out.

import type { BuilderEvent } from "./rpc.ts";

export interface ToolEntry {
  tool: string;
  file?: string;
  atMs: number;
}

export interface BuilderActivity {
  /** Rolling ring buffer of recent tool invocations, oldest first. */
  recent: ToolEntry[];
  /** Rolling tail of the builder's streamed reply text (not thinking). */
  textTail: string;
  /**
   * Input tokens from the builder's most recent completed message (usage.input)
   * — its current context occupancy. Divided by the model's contextWindow to
   * show "ctx %". Undefined until the first message completes.
   */
  lastInputTokens?: number;
}

const FILE_ARG_KEYS = ["path", "file_path", "filePath", "file"];
// How many recent tool entries to keep. The widget shows at most this many.
const MAX_RECENT = 5;

function extractFilePath(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const rec = args as Record<string, unknown>;
  for (const key of FILE_ARG_KEYS) {
    const v = rec[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

export function emptyActivity(_nowMs: number): BuilderActivity {
  return { recent: [], textTail: "" };
}

// Fold one event into the activity snapshot. Pure — returns a new object,
// never mutates. `tailBudget` caps textTail so a long turn can't grow it
// unbounded. `maxRecent` bounds the tool-history ring buffer.
export function foldActivity(
  prev: BuilderActivity,
  event: BuilderEvent,
  nowMs: number,
  tailBudget = 600,
  maxRecent = MAX_RECENT,
): BuilderActivity {
  const next: BuilderActivity = {
    recent: prev.recent,
    textTail: prev.textTail,
    lastInputTokens: prev.lastInputTokens,
  };

  switch (event.kind) {
    case "tool_execution_start": {
      const entry: ToolEntry = { tool: event.tool, file: extractFilePath(event.args), atMs: nowMs };
      // Append newest, keep only the last maxRecent.
      next.recent = [...prev.recent, entry].slice(-maxRecent);
      break;
    }
    case "usage":
      // Builder's current context occupancy (input tokens of its last message).
      next.lastInputTokens = event.inputTokens;
      break;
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
      // New turn: clear the streamed-text tail, but KEEP the recent tool
      // history so the log rolls across turns rather than blanking each turn.
      next.textTail = "";
      break;
    default:
      break;
  }

  return next;
}

// Render the activity into widget lines (pure). Returns [] when there's nothing
// to show yet. `nowMs` is the current clock so each entry's age is recomputed
// on every paint — a periodic repaint makes the "(Ns)" ages tick.
export function renderActivity(
  activity: BuilderActivity,
  nowMs: number,
  tailLines = 2,
  tailWidth = 44,
): string[] {
  const lines: string[] = [];

  for (const entry of activity.recent) {
    const target = entry.file ? ` ${entry.file}` : "";
    const ago = Math.max(0, Math.floor((nowMs - entry.atMs) / 1000));
    lines.push(`  ▸ ${entry.tool}${target}  (${ago}s)`);
  }

  const tail = activity.textTail.trim();
  if (tail) {
    // A short tail of the builder's streamed reply, wrapped, below the tool log.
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
