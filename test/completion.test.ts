import { test } from "node:test";
import assert from "node:assert/strict";
import { builderClaimedDone } from "../src/core/completion.ts";
import type { BuilderEvent } from "../src/core/rpc.ts";

function msg(text: string, thinking = ""): BuilderEvent {
  return { kind: "message_update", text, thinking };
}

test("true when the reply ends with the DONE sentinel", () => {
  assert.equal(builderClaimedDone([msg("Implemented the parser and tests.\nDONE")]), true);
});

test("false when the builder yielded mid-work without DONE (the actual bug)", () => {
  // Settled the turn after a tool error, no completion claim.
  assert.equal(builderClaimedDone([msg("", "Again, I missed oldText. I'll use the current content. Ah—")]), false);
});

test("falls back to thinking when the sentinel is only in reasoning", () => {
  assert.equal(builderClaimedDone([msg("", "everything's wired, so DONE")]), true);
});

test("word-boundary: 'abandoned'/'done-ish' prose does NOT count", () => {
  assert.equal(builderClaimedDone([msg("I abandoned that approach")]), false);
  assert.equal(builderClaimedDone([msg("the work is done, mostly")]), false); // lowercase, not the sentinel
});

test("case-sensitive: only uppercase DONE is the sentinel", () => {
  // Matches how the builder is instructed ("exactly the word DONE"); avoids
  // false positives on casual "done" in prose.
  assert.equal(builderClaimedDone([msg("done")]), false);
  assert.equal(builderClaimedDone([msg("DONE")]), true);
});

test("accumulates across multiple message_update events", () => {
  assert.equal(builderClaimedDone([msg("DO", ""), msg("NE", "")]), true);
});

test("false on an empty event stream", () => {
  assert.equal(builderClaimedDone([]), false);
});
