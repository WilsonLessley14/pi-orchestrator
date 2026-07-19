import { test } from "node:test";
import assert from "node:assert/strict";
import { extractVerdict } from "../src/core/verdict.ts";
import type { BuilderEvent } from "../src/core/rpc.ts";

function msg(text: string, thinking = ""): BuilderEvent {
  return { kind: "message_update", text, thinking };
}

test("extracts PASS from reply text", () => {
  const v = extractVerdict([msg("Looks good. PASS — all validation passed.")]);
  assert.equal(v.result, "PASS");
});

test("extracts FAIL from reply text", () => {
  const v = extractVerdict([msg("FAIL: cargo build errored on a missing import.")]);
  assert.equal(v.result, "FAIL");
});

test("FAIL wins when both words appear (stronger signal)", () => {
  const v = extractVerdict([msg("This is not a PASS. Verdict: FAIL.")]);
  assert.equal(v.result, "FAIL");
});

test("falls back to THINKING when there's no reply text (the actual bug)", () => {
  // The reviewer reasoned to a verdict but emitted no text_delta reply.
  const v = extractVerdict([msg("", "the tests all pass, so this is a PASS")]);
  assert.equal(v.result, "PASS");
  assert.equal(v.text, "");
});

test("returns null when neither PASS nor FAIL appears anywhere", () => {
  const v = extractVerdict([msg("", "hmm, they didn't quite finish the schema")]);
  assert.equal(v.result, null);
});

test("word-boundary: 'passing'/'compass' do NOT count as PASS", () => {
  assert.equal(extractVerdict([msg("the tests are passing nicely")]).result, null);
  assert.equal(extractVerdict([msg("uses a compass module")]).result, null);
});

test("prefers reply text over thinking when both have a signal", () => {
  // text says FAIL, thinking said PASS earlier — the reply is the answer.
  const v = extractVerdict([msg("Final: FAIL", "earlier I thought PASS")]);
  assert.equal(v.result, "FAIL");
});

test("concatenates across multiple message_update events", () => {
  const v = extractVerdict([msg("PA", ""), msg("SS — done", "")]);
  assert.equal(v.result, "PASS");
});
