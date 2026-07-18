import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseSpec } from "../src/core/spec.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..");

function fixture(name: string): string {
  return readFileSync(join(__dirname, "fixtures", name), "utf8");
}

test("bootstrap.md (this repo's own implementation spec) parses ok", () => {
  const text = readFileSync(join(repoRoot, "specs", "bootstrap.md"), "utf8");
  const result = parseSpec(text);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.spec.name, "pi-orchestrator-bootstrap");
  assert.equal(result.spec.checkpoints.length, 7);
  assert.equal(result.spec.checkpoints[0].id, "1-spec-parser");
  assert.ok(result.spec.context && result.spec.context.length > 0);
});

test("SPEC_FORMAT.md example parses ok", () => {
  const text = [
    "# Spec: add-retry-to-fetcher",
    "",
    "## Context",
    "TypeScript, functional core / imperative shell. No new dependencies.",
    "",
    "## Checkpoint: 1-retry-core",
    "Goal: Pure retry/backoff decision function.",
    "",
    "### Requirements",
    "- Create src/core/retry.ts exporting decide(attempt, errorKind) returning",
    '  { kind: "retry", delayMs } | { kind: "give-up" }.',
    "- Exponential backoff with jitter, max 5 attempts.",
    "",
    "### Validation",
    "```validation",
    "node --test test/retry.test.ts",
    "```",
    "",
  ].join("\n");
  const result = parseSpec(text);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.spec.checkpoints.length, 1);
  assert.deepEqual(result.spec.checkpoints[0].validation, ["node --test test/retry.test.ts"]);
});

test("missing Validation section fails with a violation naming the checkpoint", () => {
  const result = parseSpec(fixture("invalid-missing-validation.md"));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(
    result.violations.some((v) => v.message.includes("1-has-no-validation") && v.message.includes("Validation")),
    `expected a violation naming the checkpoint, got: ${JSON.stringify(result.violations)}`,
  );
});

test("duplicate checkpoint ids are rejected", () => {
  const result = parseSpec(fixture("duplicate-ids.md"));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(result.violations.some((v) => v.message.includes("duplicate checkpoint id")));
});

test("missing Goal line is rejected", () => {
  const result = parseSpec(fixture("missing-goal.md"));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(result.violations.some((v) => v.message.includes("Goal")));
});

test("unknown heading is rejected", () => {
  const result = parseSpec(fixture("unknown-heading.md"));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(result.violations.some((v) => v.message.includes("Bogus") || v.message.includes("unexpected heading")));
});

test("empty Requirements section is rejected", () => {
  const result = parseSpec(fixture("empty-requirements.md"));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(result.violations.some((v) => v.message.includes("empty") && v.message.includes("Requirements")));
});

test("all violations are reported, not just the first", () => {
  const text = [
    "# Spec: multi-violation-example",
    "",
    "## Checkpoint: 1-first",
    "Goal: Missing requirements and validation.",
    "",
    "## Checkpoint: 2-second",
    "Goal: Also missing requirements and validation.",
    "",
  ].join("\n");
  const result = parseSpec(text);
  assert.equal(result.ok, false);
  if (result.ok) return;
  // Each checkpoint is missing both Requirements and Validation: expect >= 4 violations.
  assert.ok(result.violations.length >= 4, `expected >=4 violations, got ${result.violations.length}`);
});

test("non-kebab-case spec name is rejected", () => {
  const text = [
    "# Spec: Not_Kebab_Case",
    "",
    "## Checkpoint: 1-example",
    "Goal: Demonstrate.",
    "",
    "### Requirements",
    "- Something.",
    "",
    "### Validation",
    "```validation",
    "true",
    "```",
    "",
  ].join("\n");
  const result = parseSpec(text);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(result.violations.some((v) => v.message.includes("kebab-case")));
});

test("file not starting with '# Spec:' is rejected", () => {
  const result = parseSpec("Not a spec at all.\n");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(result.violations.some((v) => v.line === 1));
});

test("spec with zero checkpoints is rejected", () => {
  const text = ["# Spec: empty-spec", "", "## Context", "Nothing here.", ""].join("\n");
  const result = parseSpec(text);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(result.violations.some((v) => v.message.includes("at least one checkpoint")));
});

test("comments and blank lines inside a validation fence are ignored", () => {
  const text = [
    "# Spec: validation-comments-example",
    "",
    "## Checkpoint: 1-example",
    "Goal: Demonstrate comment handling.",
    "",
    "### Requirements",
    "- Something.",
    "",
    "### Validation",
    "```validation",
    "# a comment",
    "",
    "true",
    "```",
    "",
  ].join("\n");
  const result = parseSpec(text);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.spec.checkpoints[0].validation, ["true"]);
});
