import { test } from "node:test";
import assert from "node:assert/strict";
import { runValidation, formatFailures } from "../src/shell/validate.ts";

const CWD = process.cwd();

test("ok=true when every command exits 0", async () => {
  const r = await runValidation(["true", "echo hi"], CWD);
  assert.equal(r.ok, true);
  assert.equal(r.results.length, 2);
  assert.ok(r.results.some((x) => x.output.includes("hi")));
});

test("ok=false and stops at the first failing command", async () => {
  const r = await runValidation(["true", "false", "echo should-not-run"], CWD);
  assert.equal(r.ok, false);
  // stopped at "false" — the third command never ran
  assert.equal(r.results.length, 2);
  assert.equal(r.results.at(-1)!.command, "false");
  assert.notEqual(r.results.at(-1)!.code, 0);
});

test("captures a non-zero exit code and stderr output", async () => {
  const r = await runValidation(["echo boom >&2; exit 3"], CWD);
  assert.equal(r.ok, false);
  assert.equal(r.results[0].code, 3);
  assert.ok(r.results[0].output.includes("boom"));
});

test("supports pipelines / && (runs via sh -c, like the reviewer would)", async () => {
  const r = await runValidation(["echo one && echo two"], CWD);
  assert.equal(r.ok, true);
  assert.ok(r.results[0].output.includes("one"));
  assert.ok(r.results[0].output.includes("two"));
});

test("empty command list is ok (nothing to pre-check)", async () => {
  const r = await runValidation([], CWD);
  assert.equal(r.ok, true);
  assert.deepEqual(r.results, []);
});

test("formatFailures shows only failing commands with code + output", async () => {
  const r = await runValidation(["echo bad >&2; exit 2"], CWD);
  const s = formatFailures(r);
  assert.ok(s.includes("$ echo bad"));
  assert.ok(s.includes("[exit 2]"));
  assert.ok(s.includes("bad"));
});
