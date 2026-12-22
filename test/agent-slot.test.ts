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

// --- worker process marker (env) --------------------------------------------
// The extension auto-loads in every pi process, including the builder/reviewer
// workers. Orchestrator-only wiring (the read-only bash-guard) must be skipped
// in workers, or the builder can't run its own build/validation commands. That
// gate keys off an env marker set on worker children.
import { workerEnv, isWorkerProcess, WORKER_ENV_FLAG, workerExcludeArgs } from "../src/shell/agent-slot.ts";

test("workerExcludeArgs denies the agent-spawning tools (not bash)", () => {
  const args = workerExcludeArgs();
  assert.equal(args[0], "--exclude-tools");
  const excluded = args[1].split(",");
  assert.ok(excluded.includes("builder_run"));
  assert.ok(excluded.includes("reviewer_run"));
  // bash is NOT excluded — the builder needs it to build/validate its work
  assert.ok(!excluded.includes("bash"), "bash must stay available to workers");
});

test("workerEnv sets the worker marker on top of the base env", () => {
  const env = workerEnv({ PATH: "/usr/bin", HOME: "/home/x" });
  assert.equal(env[WORKER_ENV_FLAG], "1");
  assert.equal(env.PATH, "/usr/bin"); // base env preserved
  assert.equal(env.HOME, "/home/x");
});

test("isWorkerProcess is true only when the marker is set", () => {
  assert.equal(isWorkerProcess({ [WORKER_ENV_FLAG]: "1" }), true);
  assert.equal(isWorkerProcess({}), false); // orchestrator process
  assert.equal(isWorkerProcess({ [WORKER_ENV_FLAG]: "0" }), false);
});

test("workerEnv output round-trips through isWorkerProcess", () => {
  assert.equal(isWorkerProcess(workerEnv({})), true);
});

// --- per-role thinking level -------------------------------------------------

import { workerThinking, thinkingArgs, thinkingEnvVar } from "../src/shell/agent-slot.ts";

test("a worker inherits the orchestrator's thinking level when no override is set", () => {
  assert.equal(workerThinking("builder", "xhigh", {}), "xhigh");
  assert.equal(workerThinking("reviewer", "low", { PI_THINKING_BUILDER: "medium" }), "low");
});

test("a role's env override sets its thinking level", () => {
  const env = { PI_THINKING_BUILDER: "medium", PI_THINKING_REVIEWER: " high " };
  assert.equal(workerThinking("builder", "xhigh", env), "medium");
  assert.equal(workerThinking("reviewer", "xhigh", env), "high");
  assert.equal(workerThinking("builder", "xhigh", { PI_THINKING_BUILDER: "" }), "xhigh");
});

test("an unknown thinking level is refused, naming the variable", () => {
  assert.throws(
    () => workerThinking("builder", "xhigh", { PI_THINKING_BUILDER: "hgih" }),
    /PI_THINKING_BUILDER=hgih is not a thinking level/,
  );
});

test("thinking args pass the level to pi, and env var names follow the role", () => {
  assert.deepEqual(thinkingArgs("medium"), ["--thinking", "medium"]);
  assert.equal(thinkingEnvVar("reviewer"), "PI_THINKING_REVIEWER");
});
