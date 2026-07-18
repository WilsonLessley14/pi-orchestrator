// Pure. JSONL codec for pi --mode rpc traffic. Framing rules per pi's rpc
// docs: strict \n delimiter, tolerate trailing \r, never throw on garbage.

export type BuilderEvent =
  | { kind: "agent_start" }
  | { kind: "agent_end"; error?: string }
  | { kind: "tool_execution_start"; tool: string; args?: unknown }
  | { kind: "tool_execution_end"; tool: string; isError: boolean }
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
      const error = typeof rec.error === "string" ? rec.error : undefined;
      return { kind: "agent_end", error };
    }

    case "tool_execution_start": {
      const tool = typeof rec.tool === "string" ? rec.tool : undefined;
      if (tool === undefined) return null;
      return { kind: "tool_execution_start", tool, args: rec.args };
    }

    case "tool_execution_end": {
      const tool = typeof rec.tool === "string" ? rec.tool : undefined;
      if (tool === undefined) return null;
      const isError = rec.isError === true;
      return { kind: "tool_execution_end", tool, isError };
    }

    case "message_update": {
      // pi nests streamed text under assistantMessageEvent.delta (thinking or
      // text deltas); there is no top-level `text` field.
      const ev = rec.assistantMessageEvent as { delta?: unknown } | undefined;
      const text = typeof ev?.delta === "string" ? ev.delta : "";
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
