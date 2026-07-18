// Pure. Compress a builder event stream into the short summary the
// orchestrator model actually sees — the context-budget workhorse.
// Deterministic: same events in, same string out.

import type { BuilderEvent } from "./rpc.ts";

interface ToolStats {
  success: number;
  failure: number;
}

const FILE_ARG_KEYS = ["path", "file_path", "filePath", "file"];

function extractFilePath(args: unknown): string | null {
  if (typeof args !== "object" || args === null) return null;
  const rec = args as Record<string, unknown>;
  for (const key of FILE_ARG_KEYS) {
    const v = rec[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}

export function digest(events: BuilderEvent[], finalMessageBudget = 500): string {
  const toolStats = new Map<string, ToolStats>();
  const files = new Set<string>();
  const errors: string[] = [];
  let finalMessage = "";
  let sawAgentEnd = false;

  // tool_execution_start carries args (where file paths live);
  // tool_execution_end carries the success/failure outcome. Correlate by
  // tool name in call order — pi does not interleave concurrent tool calls
  // for a single builder turn.
  const pendingArgsByTool: Record<string, unknown[]> = {};

  for (const ev of events) {
    switch (ev.kind) {
      case "tool_execution_start": {
        (pendingArgsByTool[ev.tool] ??= []).push(ev.args);
        const path = extractFilePath(ev.args);
        if (path) files.add(path);
        break;
      }
      case "tool_execution_end": {
        const stats = toolStats.get(ev.tool) ?? { success: 0, failure: 0 };
        if (ev.isError) stats.failure++;
        else stats.success++;
        toolStats.set(ev.tool, stats);
        pendingArgsByTool[ev.tool]?.shift();
        // The end event's result can also name a file (write/edit report the
        // path they wrote) — a fallback when start args didn't carry one.
        const resultPath = extractFilePath(ev.result);
        if (resultPath) files.add(resultPath);
        break;
      }
      case "message_update":
        finalMessage += ev.text;
        break;
      case "extension_error":
        errors.push(ev.message);
        break;
      case "agent_end":
      case "agent_settled":
        // Either signals the run/turn ended; agent_settled is the definitive
        // one but agent_end is enough to say "we saw an end".
        sawAgentEnd = true;
        break;
      default:
        break;
    }
  }

  const lines: string[] = [];

  const toolNames = [...toolStats.keys()].sort();
  if (toolNames.length > 0) {
    const parts = toolNames.map((name) => {
      const { success, failure } = toolStats.get(name)!;
      return failure > 0 ? `${name} (${success} ok, ${failure} failed)` : `${name} (${success})`;
    });
    lines.push(`Tools: ${parts.join(", ")}`);
  } else {
    lines.push("Tools: none invoked");
  }

  if (files.size > 0) {
    lines.push(`Files touched: ${[...files].sort().join(", ")}`);
  }

  if (errors.length > 0) {
    lines.push(`Errors: ${errors.join("; ")}`);
  }

  const trimmedMessage = finalMessage.trim();
  if (trimmedMessage.length > 0) {
    const truncated =
      trimmedMessage.length > finalMessageBudget
        ? trimmedMessage.slice(0, finalMessageBudget) + "…"
        : trimmedMessage;
    lines.push(`Final message: ${truncated}`);
  }

  if (!sawAgentEnd) {
    lines.push("Note: no agent_end observed in this event stream.");
  }

  return lines.join("\n");
}
