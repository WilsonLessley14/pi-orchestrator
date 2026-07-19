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
  /** Rolling tail of the agent's streamed reply text (not thinking). */
  textTail: string;
  /** Rolling tail of the agent's streamed THINKING text — shown in the widget's
   * thinking region so you can follow along loosely. Never in the digest. */
  thinkingTail: string;
  /**
   * Input tokens from the builder's most recent completed message (usage.input)
   * — its current context occupancy. Divided by the model's contextWindow to
   * show "ctx %". Undefined until the first message completes.
   */
  lastInputTokens?: number;
}

const FILE_ARG_KEYS = ["path", "file_path", "filePath", "file"];
// How many recent tool entries to keep. Must be >= the widget's tool-log region
// (TOOL_LOG_LINES in render.ts) so the panel can fill it.
const MAX_RECENT = 6;
// Cap the thinking tail (it can stream a lot); we only show the last few lines.
const THINKING_BUDGET = 1200;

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
  return { recent: [], textTail: "", thinkingTail: "" };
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
    thinkingTail: prev.thinkingTail,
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
      // text = reply (digest); thinking = reasoning (widget region only).
      if (event.thinking) {
        const t = prev.thinkingTail + event.thinking;
        next.thinkingTail = t.length > THINKING_BUDGET ? t.slice(-THINKING_BUDGET) : t;
      }
      if (event.text) {
        const combined = prev.textTail + event.text;
        next.textTail = combined.length > tailBudget ? combined.slice(-tailBudget) : combined;
      }
      break;
    }
    case "agent_start":
      // New turn: clear the streamed text + thinking tails, but KEEP the recent
      // tool history so the log rolls across turns rather than blanking each.
      next.textTail = "";
      next.thinkingTail = "";
      break;
    default:
      break;
  }

  return next;
}

// Render the activity into widget lines (pure). `nowMs` is the current clock so
// each entry's age is recomputed on every paint (a periodic repaint makes the
// "(Ns)" ages tick). Free-form (unbounded) — used for the /inspect dump.
export function renderActivity(
  activity: BuilderActivity,
  nowMs: number,
  tailLines = 2,
  tailWidth = 44,
): string[] {
  const lines: string[] = [];
  for (const entry of activity.recent) {
    lines.push(toolLine(entry, nowMs));
  }
  const tail = activity.textTail.trim();
  if (tail) {
    for (const w of wrap(tail, tailWidth).slice(-tailLines)) lines.push(`  ${w}`);
  }
  return lines;
}

function toolLine(entry: ToolEntry, nowMs: number): string {
  const target = entry.file ? ` ${entry.file}` : "";
  const ago = Math.max(0, Math.floor((nowMs - entry.atMs) / 1000));
  return `  ▸ ${entry.tool}${target}  (${ago}s)`;
}

// Render an agent's activity into a FIXED-HEIGHT body for its panel: the top
// region is the recent tool log; the bottom `thinkingLines` are a dedicated
// "thinking" region (the last few lines of the model's reasoning, so you can
// follow along loosely), separated by a subtle divider. Padded/truncated to
// exactly `bodyHeight` lines so all panels line up at a fixed height.
export function renderActivityFixed(
  activity: BuilderActivity,
  nowMs: number,
  bodyHeight: number,
  contentWidth: number,
  thinkingLines = 4,
): string[] {
  // The thinking region (divider + N lines) only appears when there's thinking
  // to show — otherwise the tool log gets the whole body. This keeps the panel
  // from showing an empty "┄ thinking ┄" region for models that don't stream
  // reasoning (thinking level off).
  const thinkingText = activity.thinkingTail.trim();
  const showThinking = thinkingText.length > 0;
  const think = showThinking ? Math.max(0, Math.min(thinkingLines, bodyHeight - 2)) : 0;
  const toolRegion = Math.max(0, bodyHeight - think - (think > 0 ? 1 : 0));

  const toolLines = activity.recent.slice(-toolRegion).map((e) => toolLine(e, nowMs));
  while (toolLines.length < toolRegion) toolLines.push("");

  const out = [...toolLines];

  if (think > 0) {
    out.push("  ┄ thinking ┄");
    const wrapped = wrap(thinkingText, contentWidth - 2).slice(-think);
    for (let i = 0; i < think; i++) {
      out.push(wrapped[i] !== undefined ? `  ${wrapped[i]}` : "");
    }
  }

  return out.slice(0, bodyHeight);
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
