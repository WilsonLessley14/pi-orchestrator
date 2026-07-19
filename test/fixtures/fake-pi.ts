#!/usr/bin/env node
// A stand-in for `pi --mode rpc` used by test/builder.test.ts. Speaks the
// same strict-JSONL protocol as real pi over stdin/stdout. Its behavior is
// chosen by the FAKE_PI_SCENARIO env var:
//
//   happy   — prompt -> agent_start, a tool call, agent_end. Repeats per prompt.
//   hang    — prompt -> agent_start only, then never emits agent_end.
//   crash   — prompt -> agent_start, then the process exits non-zero.
//   respond — answers get_state with a response event carrying scripted data.
//
// Reads commands as JSONL from stdin (one JSON object per line, shape from
// core/rpc.ts encodeCommand), writes events as JSONL to stdout.

import { createInterface } from "node:readline";

const scenario = process.env.FAKE_PI_SCENARIO ?? "happy";

// Report the --session-dir this child was spawned against so tests can assert
// that freshSession() rotates it between phases. Mirrors pi's real arg.
const sessionDirIdx = process.argv.indexOf("--session-dir");
const sessionDir = sessionDirIdx !== -1 ? process.argv[sessionDirIdx + 1] : "";
// Report --exclude-tools so a test can assert worker agents deny agent-spawning.
const excludeIdx = process.argv.indexOf("--exclude-tools");
const excludeTools = excludeIdx !== -1 ? process.argv[excludeIdx + 1] : "";

function emit(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const rl = createInterface({ input: process.stdin, terminal: false });

// Exit promptly when the parent closes our stdin (builder.kill() does
// child.stdin.end()). Without this the child lingers after kill(), keeping the
// test runner's event loop alive and hanging `node --test` on exit.
rl.on("close", () => process.exit(0));

rl.on("line", (line) => {
  if (line.trim() === "") return;
  let cmd: Record<string, unknown>;
  try {
    cmd = JSON.parse(line);
  } catch {
    return;
  }

  // pi's RPC uses `type` as the command discriminator; it echoes `id`.
  const command = cmd.type;
  const id = cmd.id;

  if (command === "get_state") {
    emit({
      type: "response",
      id,
      command: "get_state",
      success: true,
      data: { messageCount: 1, sessionDir, excludeTools },
    });
    return;
  }

  if (command === "abort") {
    emit({ type: "response", id, command: "abort", success: true });
    return;
  }

  // `steer` interrupts an IN-PROGRESS turn; on an idle builder pi treats it as
  // a no-op (no new turn, no agent_end). Modeling that faithfully is what makes
  // the "send() must use prompt, not steer" contract testable: a steer to this
  // idle fixture produces only a response and then silence, so a waitForEnd
  // would hang — exactly the real bug.
  if (command === "steer") {
    emit({ type: "response", id, command, success: true });
    return; // idle: nothing to steer, no turn starts
  }

  if (command === "prompt") {
    emit({ type: "response", id, command, success: true });

    if (scenario === "hang") {
      emit({ type: "agent_start" });
      return; // never ends
    }

    if (scenario === "crash") {
      emit({ type: "agent_start" });
      process.exitCode = 1;
      process.exit(1);
    }

    if (scenario === "compaction") {
      // Overflow-compaction: first run ends with willRetry:true (NOT the real
      // end), pi auto-retries a second run, then the turn settles. waitForEnd
      // must wait through the retry to agent_settled, not resolve on the first
      // agent_end.
      emit({ type: "agent_start" });
      emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "write", args: { path: "a.rs" } });
      emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "write", isError: false });
      emit({ type: "compaction_start", reason: "overflow" });
      emit({ type: "compaction_end" });
      emit({ type: "agent_end", messages: [], willRetry: true }); // NOT the end
      // auto-retry: a second run
      emit({ type: "tool_execution_start", toolCallId: "t2", toolName: "bash", args: { cmd: "cargo test" } });
      emit({ type: "tool_execution_end", toolCallId: "t2", toolName: "bash", isError: false });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "done after retry" } });
      emit({ type: "agent_end", messages: [], willRetry: false });
      emit({ type: "agent_settled" });
      return;
    }

    // happy / respond — field names match pi's real wire (toolName, not tool).
    // Real sequence ends agent_end (terminal) then agent_settled.
    emit({ type: "agent_start" });
    emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { cmd: "echo hi" } });
    emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", isError: false, result: "hi" });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "done" } });
    emit({ type: "agent_end", messages: [], willRetry: false });
    emit({ type: "agent_settled" });
  }
});
