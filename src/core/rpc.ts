// Pure. JSONL codec for pi --mode rpc traffic. Framing rules per pi's rpc
// docs: strict \n delimiter, tolerate trailing \r, never throw on garbage.

// Event field names match pi's agent runtime verbatim (passed through raw in
// rpc-mode.ts, no renaming): tool events use `toolName`/`toolCallId` and the
// end event carries `result`. agent_end carries the full `messages` array,
// not a top-level error string. We normalize to our own `tool` field for the
// rest of the pipeline, but the WIRE name is `toolName`.
export type BuilderEvent =
  | { kind: "agent_start" }
  // agent_end ends ONE low-level run. After an overflow-compaction it carries
  // willRetry:true and pi auto-retries with ANOTHER run — so agent_end is NOT
  // reliably "the turn is done". agent_settled is. We surface willRetry so the
  // shell can tell a mid-turn end (keep waiting) from a terminal one.
  | { kind: "agent_end"; willRetry: boolean }
  // The definitive "the whole turn has settled — pi will not auto-continue
  // (retry / compaction-retry / queued follow-up)" signal. This is what
  // waitForEnd should key off, not agent_end.
  | { kind: "agent_settled" }
  | { kind: "tool_execution_start"; tool: string; args?: unknown }
  | { kind: "tool_execution_end"; tool: string; isError: boolean; result?: unknown }
  | { kind: "message_update"; text: string }
  | { kind: "extension_error"; message: string }
  | { kind: "response"; id: string; command: string; success: boolean; data?: unknown };

export type Command =
  | { kind: "prompt"; id: string; text: string }
  | { kind: "steer"; id: string; text: string }
  | { kind: "abort"; id: string }
  | { kind: "get_state"; id: string };

/**
 * Split raw child-process stdout on strict \n, tolerating a trailing \r on
 * each line. Never treats other Unicode separators as delimiters.
 */
export function splitLines(chunk: string): string[] {
  return chunk.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

/** One stdout line → typed event, or null for lines we don't care about. */
export function parseEventLine(line: string): BuilderEvent | null {
  const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (trimmed.trim() === "") return null;

  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (typeof obj !== "object" || obj === null) return null;
  const rec = obj as Record<string, unknown>;
  const type = rec.type;
  if (typeof type !== "string") return null;

  switch (type) {
    case "agent_start":
      return { kind: "agent_start" };

    case "agent_end": {
      // willRetry:true means pi will auto-retry (e.g. after overflow
      // compaction) — the turn is NOT done. Default false when absent.
      const willRetry = rec.willRetry === true;
      return { kind: "agent_end", willRetry };
    }

    case "agent_settled":
      // The whole turn has settled; pi will not auto-continue. This is the
      // real "done" signal.
      return { kind: "agent_settled" };

    case "tool_execution_start": {
      // pi's wire field is `toolName` (not `tool`). Reading `tool` here was
      // the churn bug: every builder tool call parsed to null and got dropped,
      // so the digest reported "Tools: none invoked" while files were written.
      const tool = typeof rec.toolName === "string" ? rec.toolName : undefined;
      if (tool === undefined) return null;
      return { kind: "tool_execution_start", tool, args: rec.args };
    }

    case "tool_execution_end": {
      const tool = typeof rec.toolName === "string" ? rec.toolName : undefined;
      if (tool === undefined) return null;
      const isError = rec.isError === true;
      return { kind: "tool_execution_end", tool, isError, result: rec.result };
    }

    case "message_update": {
      // pi nests streamed text under assistantMessageEvent.delta. Only
      // text_delta is the builder's actual reply — thinking_delta and
      // toolcall_delta also carry `delta`, but folding those into the digest's
      // "Final message" buried the real output under the builder's inner
      // monologue (a major source of orchestrator churn). Ignore all but text.
      const ev = rec.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
      const text = ev?.type === "text_delta" && typeof ev.delta === "string" ? ev.delta : "";
      return { kind: "message_update", text };
    }

    case "extension_error": {
      const message = typeof rec.message === "string" ? rec.message : "unknown extension error";
      return { kind: "extension_error", message };
    }

    case "response": {
      // pi echoes our client-supplied `id`; tolerate its absence rather than
      // dropping the response entirely.
      const id = typeof rec.id === "string" ? rec.id : "";
      const command = typeof rec.command === "string" ? rec.command : undefined;
      if (command === undefined) return null;
      const success = rec.success === true;
      return { kind: "response", id, command, success, data: rec.data };
    }

    default:
      return null;
  }
}

// Command → single JSON line (no trailing newline). pi's RPC uses `type` as
// the command discriminator (NOT `command`) and `message` for prompt/steer
// text (NOT `text`); it echoes a client-supplied `id` back on the response.
export function encodeCommand(cmd: Command): string {
  switch (cmd.kind) {
    case "prompt":
      return JSON.stringify({ type: "prompt", id: cmd.id, message: cmd.text });
    case "steer":
      return JSON.stringify({ type: "steer", id: cmd.id, message: cmd.text });
    case "abort":
      return JSON.stringify({ type: "abort", id: cmd.id });
    case "get_state":
      return JSON.stringify({ type: "get_state", id: cmd.id });
  }
}
