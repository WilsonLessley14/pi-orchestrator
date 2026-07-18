// Pure. The reviewer may make MINOR edits (fix trivial issues inline instead of
// bouncing to a fresh builder), but "minor" must be enforced or it becomes a
// second builder. The reviewer runs in its own pi --mode rpc process, so we
// cannot BLOCK its individual write/edit calls from the orchestrator (our
// tool_call hook only sees the orchestrator's own calls). Instead we OBSERVE the
// reviewer's write/edit events (they stream to us like all tool events) and
// accumulate the change size per checkpoint; when it crosses the budget the
// shell aborts the reviewer's turn (via the existing interrupt() path) and hands
// back to the orchestrator to respawn a builder.
//
// Honest limitation: enforcement is by ABORT, not prevention — the reviewer may
// complete one over-budget edit before the abort lands. The budget is a cap on
// cumulative scope, not a hard per-file gate.

// Count the lines a piece of text introduces. Empty string = 0 lines.
function lineCount(text: string): number {
  if (text.length === 0) return 0;
  // number of newlines + 1 (a non-empty chunk with no newline is one line)
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") n++;
  return n;
}

// Lines a single write/edit tool call introduces, read from its args.
//   write: { path, content }              -> lines of content
//   edit:  { path, edits: [{newText,...}] } -> sum of newText lines
// Unknown/other tools contribute 0 (only write/edit count toward the cap).
export function editSize(tool: string, args: unknown): number {
  if (typeof args !== "object" || args === null) return 0;
  const rec = args as Record<string, unknown>;

  if (tool === "write") {
    return typeof rec.content === "string" ? lineCount(rec.content) : 0;
  }

  if (tool === "edit") {
    const edits = rec.edits;
    if (!Array.isArray(edits)) return 0;
    let total = 0;
    for (const e of edits) {
      if (e && typeof e === "object") {
        const nt = (e as Record<string, unknown>).newText;
        if (typeof nt === "string") total += lineCount(nt);
      }
    }
    return total;
  }

  return 0;
}

export interface EditBudget {
  /** Cap on cumulative lines written/edited by the reviewer this checkpoint. */
  maxLines: number;
  /** Lines spent so far this checkpoint. */
  usedLines: number;
}

export function newBudget(maxLines: number): EditBudget {
  return { maxLines, usedLines: 0 };
}

// Fold one tool call into the budget. Returns the updated budget and whether it
// is NOW over cap (a transition the caller acts on by aborting the reviewer).
export function chargeEdit(budget: EditBudget, tool: string, args: unknown): { budget: EditBudget; overCap: boolean } {
  const cost = editSize(tool, args);
  if (cost === 0) return { budget, overCap: budget.usedLines > budget.maxLines };
  const usedLines = budget.usedLines + cost;
  const next = { maxLines: budget.maxLines, usedLines };
  return { budget: next, overCap: usedLines > budget.maxLines };
}
