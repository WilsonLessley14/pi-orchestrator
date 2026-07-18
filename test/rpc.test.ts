import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEventLine, encodeCommand, splitLines } from "../src/core/rpc.ts";

test("parses agent_start", () => {
  const ev = parseEventLine('{"type":"agent_start"}');
  assert.deepEqual(ev, { kind: "agent_start" });
});

test("parses agent_end without willRetry (terminal end, defaults false)", () => {
  const ev = parseEventLine('{"type":"agent_end","messages":[{"role":"assistant"}]}');
  assert.deepEqual(ev, { kind: "agent_end", willRetry: false });
});

test("parses agent_end with willRetry:true (mid-turn, pi will auto-retry)", () => {
  const ev = parseEventLine('{"type":"agent_end","willRetry":true}');
  assert.deepEqual(ev, { kind: "agent_end", willRetry: true });
});

test("parses agent_settled (the definitive turn-end signal)", () => {
  const ev = parseEventLine('{"type":"agent_settled"}');
  assert.deepEqual(ev, { kind: "agent_settled" });
});

test("message_end yields a usage event with the message's input tokens", () => {
  const line = '{"type":"message_end","message":{"role":"assistant","usage":{"input":30140,"output":512,"total":30652}}}';
  const ev = parseEventLine(line);
  assert.deepEqual(ev, { kind: "usage", inputTokens: 30140 });
});

test("message_end without usage.input is ignored (returns null)", () => {
  assert.equal(parseEventLine('{"type":"message_end","message":{"role":"user"}}'), null);
  assert.equal(parseEventLine('{"type":"message_end","message":{"role":"assistant","usage":{}}}'), null);
});

test("parses tool_execution_start with args (wire field is toolName)", () => {
  const ev = parseEventLine('{"type":"tool_execution_start","toolCallId":"t1","toolName":"bash","args":{"cmd":"ls"}}');
  assert.deepEqual(ev, { kind: "tool_execution_start", tool: "bash", args: { cmd: "ls" } });
});

test("tool_execution_start with the OLD `tool` field is dropped (regression guard)", () => {
  // pi's real field is `toolName`; a bare `tool` must NOT parse — this was the
  // churn bug where every builder tool call was silently dropped.
  assert.equal(parseEventLine('{"type":"tool_execution_start","tool":"bash"}'), null);
});

test("parses tool_execution_end success and failure (with result)", () => {
  const ok = parseEventLine('{"type":"tool_execution_end","toolCallId":"t1","toolName":"bash","isError":false,"result":"ok"}');
  assert.deepEqual(ok, { kind: "tool_execution_end", tool: "bash", isError: false, result: "ok" });

  const fail = parseEventLine('{"type":"tool_execution_end","toolCallId":"t1","toolName":"bash","isError":true}');
  assert.deepEqual(fail, { kind: "tool_execution_end", tool: "bash", isError: true, result: undefined });
});

test("parses message_update text_delta as reply text (thinking empty)", () => {
  const ev = parseEventLine('{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"hello"}}');
  assert.deepEqual(ev, { kind: "message_update", text: "hello", thinking: "" });
});

test("parses message_update thinking_delta as thinking (text empty)", () => {
  const ev = parseEventLine('{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"hmm"}}');
  assert.deepEqual(ev, { kind: "message_update", text: "", thinking: "hmm" });
});

test("message_update with no delta yields empty text + thinking", () => {
  const ev = parseEventLine('{"type":"message_update","assistantMessageEvent":{"type":"thinking_start"}}');
  assert.deepEqual(ev, { kind: "message_update", text: "", thinking: "" });
});

test("parses extension_error", () => {
  const ev = parseEventLine('{"type":"extension_error","message":"broken tool call"}');
  assert.deepEqual(ev, { kind: "extension_error", message: "broken tool call" });
});

test("parses response with success and data", () => {
  const ev = parseEventLine('{"type":"response","id":"abc","command":"get_state","success":true,"data":{"turn":3}}');
  assert.deepEqual(ev, { kind: "response", id: "abc", command: "get_state", success: true, data: { turn: 3 } });
});

test("parses a response with no id (pi omits it when none was sent)", () => {
  const ev = parseEventLine('{"type":"response","command":"prompt","success":true}');
  assert.deepEqual(ev, { kind: "response", id: "", command: "prompt", success: true, data: undefined });
});

test("parses response failure without data", () => {
  const ev = parseEventLine('{"type":"response","id":"abc","command":"prompt","success":false}');
  assert.deepEqual(ev, { kind: "response", id: "abc", command: "prompt", success: false, data: undefined });
});

test("returns null for blank lines", () => {
  assert.equal(parseEventLine(""), null);
  assert.equal(parseEventLine("   "), null);
});

test("returns null for malformed JSON, never throws", () => {
  assert.doesNotThrow(() => parseEventLine("{not json"));
  assert.equal(parseEventLine("{not json"), null);
});

test("returns null for JSON that isn't an object", () => {
  assert.equal(parseEventLine("42"), null);
  assert.equal(parseEventLine('"a string"'), null);
  assert.equal(parseEventLine("null"), null);
  assert.equal(parseEventLine("[1,2,3]"), null);
});

test("returns null for unrecognized event types", () => {
  assert.equal(parseEventLine('{"type":"something_new"}'), null);
});

test("returns null for missing type field", () => {
  assert.equal(parseEventLine('{"foo":"bar"}'), null);
});

test("tolerates a trailing \\r on the line", () => {
  const ev = parseEventLine('{"type":"agent_start"}\r');
  assert.deepEqual(ev, { kind: "agent_start" });
});

// pi's RPC discriminator is `type` (not `command`); prompt/steer text is
// `message` (not `text`).
test("encodeCommand: prompt", () => {
  const line = encodeCommand({ kind: "prompt", id: "1", text: "do the thing" });
  assert.deepEqual(JSON.parse(line), { type: "prompt", id: "1", message: "do the thing" });
});

test("encodeCommand: steer", () => {
  const line = encodeCommand({ kind: "steer", id: "2", text: "actually do this instead" });
  assert.deepEqual(JSON.parse(line), { type: "steer", id: "2", message: "actually do this instead" });
});

test("encodeCommand: abort", () => {
  const line = encodeCommand({ kind: "abort", id: "3" });
  assert.deepEqual(JSON.parse(line), { type: "abort", id: "3" });
});

test("encodeCommand: get_state", () => {
  const line = encodeCommand({ kind: "get_state", id: "4" });
  assert.deepEqual(JSON.parse(line), { type: "get_state", id: "4" });
});

test("encodeCommand output has no trailing newline", () => {
  const line = encodeCommand({ kind: "abort", id: "5" });
  assert.ok(!line.endsWith("\n"));
});

test("splitLines splits strictly on \\n and strips trailing \\r", () => {
  const lines = splitLines('{"a":1}\r\n{"b":2}\n{"c":3}');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
});

test("splitLines does not split on other unicode separators", () => {
  const lines = splitLines("line-with- -not-a-newline\nnext-line");
  assert.deepEqual(lines, ["line-with- -not-a-newline", "next-line"]);
});
