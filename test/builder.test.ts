import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createBuilder, ProcessExitedError, TimeoutError } from "../src/shell/builder.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fakePi = join(__dirname, "fixtures", "fake-pi.ts");
const repoRoot = join(__dirname, "..");

function fakeBuilder(scenario: "happy" | "hang" | "crash") {
  return createBuilder({
    cwd: repoRoot,
    sessionFile: join(repoRoot, ".pi-test-session"),
    spawnCommand: process.execPath,
    spawnArgv: [fakePi],
    // fake-pi.ts reads its behavior from FAKE_PI_SCENARIO; spawn doesn't take
    // env overrides in SpawnOptions, so scenario selection happens via a
    // wrapper env var set for this test process before requiring the child
    // to inherit it.
  });
}

function withScenario<T>(scenario: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.FAKE_PI_SCENARIO;
  process.env.FAKE_PI_SCENARIO = scenario;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.FAKE_PI_SCENARIO;
    else process.env.FAKE_PI_SCENARIO = prev;
  });
}

test("happy path: start resolves and waitForEnd returns the full event stream ending in agent_end", async () => {
  await withScenario("happy", async () => {
    const b = fakeBuilder("happy");
    await b.start("do the thing");
    const events = await b.waitForEnd(5000);
    assert.ok(events.some((e) => e.kind === "agent_start"));
    assert.equal(events.at(-1)!.kind, "agent_end");
    assert.ok(events.some((e) => e.kind === "tool_execution_start" && e.tool === "bash"));
    await b.kill();
  });
});

test("status reports alive with get_state data while the child is running", async () => {
  await withScenario("happy", async () => {
    const b = fakeBuilder("happy");
    await b.start("do the thing");
    const s = await b.status();
    assert.equal(s.alive, true);
    assert.deepEqual(s.state, { messageCount: 1 });
    await b.waitForEnd(5000);
    await b.kill();
  });
});

test("status reports not alive before start / after kill", async () => {
  await withScenario("happy", async () => {
    const b = fakeBuilder("happy");
    const before = await b.status();
    assert.equal(before.alive, false);

    await b.start("do the thing");
    await b.waitForEnd(5000);
    await b.kill();

    const after = await b.status();
    assert.equal(after.alive, false);
  });
});

test("hang scenario: waitForEnd rejects with TimeoutError", async () => {
  await withScenario("hang", async () => {
    const b = fakeBuilder("hang");
    await b.start("do the thing");
    await assert.rejects(() => b.waitForEnd(200), TimeoutError);
    await b.kill();
  });
});

test("crash scenario: waitForEnd rejects with ProcessExitedError", async () => {
  await withScenario("crash", async () => {
    const b = fakeBuilder("crash");
    await b.start("do the thing");
    await assert.rejects(() => b.waitForEnd(5000), ProcessExitedError);
    await b.kill();
  });
});

test("send() after start() drives a second turn ending in agent_end", async () => {
  await withScenario("happy", async () => {
    const b = fakeBuilder("happy");
    await b.start("first tranche");
    await b.waitForEnd(5000);

    await b.send("second tranche");
    const events = await b.waitForEnd(5000);
    assert.equal(events.at(-1)!.kind, "agent_end");
    await b.kill();
  });
});

test("kill() then start() again resumes with a fresh process", async () => {
  await withScenario("happy", async () => {
    const b = fakeBuilder("happy");
    await b.start("first");
    await b.waitForEnd(5000);
    await b.kill();

    await b.start("second, after respawn");
    const events = await b.waitForEnd(5000);
    assert.equal(events.at(-1)!.kind, "agent_end");
    await b.kill();
  });
});
