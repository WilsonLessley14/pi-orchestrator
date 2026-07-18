import { test } from "node:test";
import assert from "node:assert/strict";
import { editSize, newBudget, chargeEdit } from "../src/core/edit-cap.ts";

test("editSize: write counts content lines", () => {
  assert.equal(editSize("write", { path: "a.rs", content: "one\ntwo\nthree" }), 3);
  assert.equal(editSize("write", { path: "a.rs", content: "single" }), 1);
  assert.equal(editSize("write", { path: "a.rs", content: "" }), 0);
});

test("editSize: edit sums newText lines across the edits array", () => {
  const args = {
    path: "a.rs",
    edits: [
      { oldText: "x", newText: "line1\nline2" },
      { oldText: "y", newText: "line3" },
    ],
  };
  assert.equal(editSize("edit", args), 3);
});

test("editSize: non-write/edit tools contribute 0", () => {
  assert.equal(editSize("read", { path: "a.rs" }), 0);
  assert.equal(editSize("bash", { command: "cargo test" }), 0);
});

test("editSize: malformed args are 0, never throws", () => {
  assert.equal(editSize("write", null), 0);
  assert.equal(editSize("write", { path: "a.rs" }), 0); // no content
  assert.equal(editSize("edit", { path: "a.rs", edits: "nope" }), 0);
  assert.equal(editSize("edit", { path: "a.rs", edits: [{ oldText: "x" }] }), 0); // no newText
});

test("chargeEdit accumulates and flips overCap once the budget is exceeded", () => {
  let b = newBudget(5);
  let r = chargeEdit(b, "write", { path: "a", content: "l1\nl2\nl3" }); // 3
  assert.equal(r.budget.usedLines, 3);
  assert.equal(r.overCap, false);

  r = chargeEdit(r.budget, "write", { path: "b", content: "l4\nl5" }); // +2 = 5 (== cap, not over)
  assert.equal(r.budget.usedLines, 5);
  assert.equal(r.overCap, false);

  r = chargeEdit(r.budget, "edit", { path: "c", edits: [{ oldText: "", newText: "l6" }] }); // +1 = 6 (> cap)
  assert.equal(r.budget.usedLines, 6);
  assert.equal(r.overCap, true);
});

test("chargeEdit: zero-cost calls (read/bash) don't change usage but reflect current over state", () => {
  const b = newBudget(2);
  const spent = chargeEdit(b, "write", { path: "a", content: "l1\nl2\nl3" }).budget; // 3 > 2
  const r = chargeEdit(spent, "read", { path: "x" }); // 0 cost
  assert.equal(r.budget.usedLines, 3);
  assert.equal(r.overCap, true); // still over from the earlier write
});

test("chargeEdit is pure (returns new budget, doesn't mutate input)", () => {
  const b = newBudget(10);
  chargeEdit(b, "write", { path: "a", content: "x\ny" });
  assert.equal(b.usedLines, 0);
});
