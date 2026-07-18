// Pure. JSONL codec for pi --mode rpc traffic. Framing rules per pi's rpc
// docs: strict \n delimiter, tolerate trailing \r, never throw on garbage.
//
// Field names are checked against pi's REAL types: the streamed agent events
// are typed AgentSessionEvent (from @earendil-works/pi-coding-agent, a
// type-only devDep, erased at runtime). Narrowing through that type means a
// wrong field name (e.g. `tool` instead of `toolName`) or a nonexistent
// variant is a COMPILE error — the class of bug that caused three prod hangs
// (toolName, willRetry, agent_settled). extension_error and response are
// RPC-frame events, NOT AgentSessionEvent, so they stay hand-parsed below.

import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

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
  // Streamed deltas. `text` is the reply (text_delta) — this is what the digest
  // uses. `thinking` is the model's reasoning (thinking_delta) — shown loosely
  // in the widget's thinking region but NOT folded into the digest. Exactly one
  // is non-empty per event (the other is "").
  | { kind: "message_update"; text: string; thinking: string }
  // message_end carries the completed assistant message with its token usage.
  // inputTokens (usage.input) is the builder's current context occupancy — we
  // divide it by the model's contextWindow for the "ctx %" in the widget.
  | { kind: "usage"; inputTokens: number }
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

  // The AgentSessionEvent family (agent_*, tool_execution_*, message_*, …). We
  // narrow the untrusted record to the REAL union so field reads are compiler-
  // checked, then still guard VALUES (the wire is untrusted — a partial line
  // could omit or lie about a field). A wrong field name here fails to compile.
  const sessionEvent = tryAgentSessionEvent(rec, type);
  if (sessionEvent !== undefined) return sessionEvent;

  // RPC-frame events (NOT AgentSessionEvent) — hand-parsed.
  switch (type) {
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

// Narrow an untrusted wire record to our internal event IF it is one of the
// AgentSessionEvent variants we track; returns undefined for anything else
// (so the caller can try the RPC-frame parsers). `type` is passed in already
// validated as a string.
//
// The record is viewed AS the real AgentSessionEvent union, so every field
// access below (e.type, e.toolName, e.willRetry, e.assistantMessageEvent…) is
// checked by tsc against pi's published types. Value-level guards remain
// because the wire is untrusted, but a misspelled field or a variant that
// doesn't exist in the real union is now a compile error.
function tryAgentSessionEvent(rec: Record<string, unknown>, type: string): BuilderEvent | null | undefined {
  const e = rec as unknown as AgentSessionEvent;
  switch (type) {
    case "agent_start":
      return { kind: "agent_start" };

    case "agent_end":
      // willRetry:true means pi will auto-retry (e.g. after overflow
      // compaction) — the turn is NOT done. Guard the value (default false).
      return { kind: "agent_end", willRetry: readAgentEndWillRetry(e) };

    case "agent_settled":
      // The whole turn has settled; pi will not auto-continue — the real
      // "done" signal.
      return { kind: "agent_settled" };

    case "tool_execution_start": {
      // Real field is `toolName` (checked by the AgentSessionEvent view). The
      // old codec read `tool`, dropping every tool call ("Tools: none invoked"
      // while files were written).
      if (e.type !== "tool_execution_start") return null;
      const tool = typeof e.toolName === "string" ? e.toolName : undefined;
      if (tool === undefined) return null;
      return { kind: "tool_execution_start", tool, args: e.args };
    }

    case "tool_execution_end": {
      if (e.type !== "tool_execution_end") return null;
      const tool = typeof e.toolName === "string" ? e.toolName : undefined;
      if (tool === undefined) return null;
      const isError = e.isError === true;
      return { kind: "tool_execution_end", tool, isError, result: e.result };
    }

    case "message_update": {
      if (e.type !== "message_update") return null;
      // Streamed deltas live in assistantMessageEvent. text_delta is the reply
      // (goes to the digest); thinking_delta is the model's reasoning (widget
      // thinking region only — never the digest, to avoid burying real output
      // under inner monologue, the churn we fixed before). toolcall_delta also
      // carries a `delta` but we ignore it.
      const ame = e.assistantMessageEvent;
      // Narrow to the delta-bearing variants (the pinned type only has `delta`
      // on text_delta/thinking_delta/toolcall_delta).
      const text = ame?.type === "text_delta" && typeof ame.delta === "string" ? ame.delta : "";
      const thinking = ame?.type === "thinking_delta" && typeof ame.delta === "string" ? ame.delta : "";
      return { kind: "message_update", text, thinking };
    }

    case "message_end": {
      if (e.type !== "message_end") return null;
      // The completed assistant message carries usage. usage.input is the
      // current context size the model saw this turn. AgentMessage is a union;
      // only the assistant variant has usage, so guard the shape.
      const msg = e.message as { usage?: { input?: unknown } } | undefined;
      const input = msg?.usage?.input;
      if (typeof input !== "number") return null;
      return { kind: "usage", inputTokens: input };
    }

    default:
      return undefined; // not an event we track here; try RPC-frame parsers
  }
}

// Read willRetry off an agent_end event with a value guard. Narrowed to the
// agent_end variant so tsc confirms willRetry is a real field of it.
function readAgentEndWillRetry(e: AgentSessionEvent): boolean {
  return e.type === "agent_end" && e.willRetry === true;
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
