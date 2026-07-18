import { test } from "node:test";
import assert from "node:assert/strict";
import { makeSlot, type AgentSlot } from "../src/shell/agent-slot.ts";
import type { BuilderHandle } from "../src/shell/builder.ts";

// A stand-in handle; makeSlot doesn't call it, it just holds the reference.
const fakeHandle = {} as BuilderHandle;

test("makeSlot initializes a fresh, empty slot for a role", () => {
  const s = makeSlot("builder", fakeHandle);
  assert.equal(s.role, "builder");
  assert.equal(s.handle, fakeHandle);
  assert.equal(s.interrupted, false);
  assert.equal(s.contextWindow, undefined);
  assert.deepEqual(s.activity.recent, []);
  assert.equal(s.activity.textTail, "");
});

test("slots for different roles are independent", () => {
  const b = makeSlot("builder", fakeHandle);
  const r = makeSlot("reviewer", fakeHandle);
  assert.equal(b.role, "builder");
  assert.equal(r.role, "reviewer");
  // mutating one does not affect the other
  b.interrupted = true;
  b.contextWindow = 64000;
  assert.equal(r.interrupted, false);
  assert.equal(r.contextWindow, undefined);
});

test("the AgentSlot shape carries everything a live panel needs", () => {
  // Compile-time-ish check that the fields the widget/inspect read exist.
  const s: AgentSlot = makeSlot("reviewer", fakeHandle);
  s.activity.lastInputTokens = 30000;
  s.contextWindow = 64000;
  s.interrupted = true;
  assert.equal(s.activity.lastInputTokens, 30000);
});
