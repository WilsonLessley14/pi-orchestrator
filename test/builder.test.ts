import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createBuilder, ProcessExitedError, TimeoutError } from "../src/shell/builder.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fakePi = join(__dirname, "fixtures", "fake-pi.ts");
const repoRoot = join(__dirname, "..");

function fakeBuilder(scenario: "happy" | "hang" | "crash" | "compaction", extraArgs?: string[]) {
  return createBuilder({
    cwd: repoRoot,
    sessionFile: join(repoRoot, ".pi-test-session"),
    spawnCommand: process.execPath,
    spawnArgv: [fakePi],
    extraArgs,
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
    // get_state carries messageCount (the turn proxy) plus the fixture's
    // reported sessionDir; assert on the field the shell actually reads.
    assert.equal((s.state as { messageCount: number }).messageCount, 1);
    await b.waitForEnd(5000);
    await b.kill();
  });
});

test("extraArgs (worker exclude-tools) reach the spawned child", async () => {
  await withScenario("happy", async () => {
    const b = fakeBuilder("happy", ["--exclude-tools", "reviewer_run,builder_run"]);
    await b.start("do the thing");
    const s = await b.status();
    assert.equal((s.state as { excludeTools: string }).excludeTools, "reviewer_run,builder_run");
    await b.waitForEnd(5000);
    await b.kill();
  });
});

test("kill() actually terminates the child process (no leak)", async () => {
  await withScenario("hang", async () => {
    const b = fakeBuilder("hang");
    await b.start("churn");
    // let the child spawn, grab its liveness, then kill and confirm it's gone
    const alive = await b.status();
    assert.equal(alive.alive, true);
    await b.kill();
    const after = await b.status();
    assert.equal(after.alive, false);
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

test("compaction: waitForEnd waits through willRetry agent_end to agent_settled", async () => {
  // The overflow-compaction bug: pi emits agent_end{willRetry:true}, auto-
  // retries, then agent_settled. Resolving on the first agent_end would return
  // mid-turn; waiting only for a terminal agent_end could hang. waitForEnd must
  // return the FULL stream ending at agent_settled, including the retry's tools.
  await withScenario("compaction", async () => {
    const b = fakeBuilder("compaction");
    await b.start("do it");
    const events = await b.waitForEnd(5000);
    // Resolves on the first TERMINAL end — the non-retry agent_end (which
    // immediately precedes agent_settled and means the same thing). The key is
    // that it did NOT stop at the willRetry:true agent_end.
    const last = events.at(-1)!;
    assert.ok(
      last.kind === "agent_settled" || (last.kind === "agent_end" && last.willRetry === false),
      `expected a terminal end, got ${last.kind}`,
    );
    // the second-run (post-retry) bash tool must be present — proof we waited
    // through the retry and didn't stop at the first (willRetry) agent_end.
    const bashEnds = events.filter((e) => e.kind === "tool_execution_end" && e.tool === "bash");
    assert.equal(bashEnds.length, 1);
    assert.ok(events.some((e) => e.kind === "agent_end" && e.willRetry === true));
    await b.kill();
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

test("interrupt() unblocks an in-flight waitForEnd on a stuck builder", async () => {
  // The runaway-loop case: the builder never reaches a terminal event (hang
  // scenario stands in for a churn loop). A human /inspect calls interrupt(),
  // which must make waitForEnd resolve early with events-so-far instead of
  // waiting out the full timeout.
  await withScenario("hang", async () => {
    const b = fakeBuilder("hang");
    await b.start("churn forever");
    const wait = b.waitForEnd(60000); // long timeout; interrupt should beat it
    // give the child a moment to emit agent_start, then interrupt
    await new Promise((r) => setTimeout(r, 100));
    await b.interrupt();
    const events = await wait; // resolves (does NOT reject/timeout)
    assert.ok(Array.isArray(events));
    assert.ok(events.some((e) => e.kind === "agent_start"));
    // it resolved WITHOUT a terminal event (that's the point of interrupt)
    assert.ok(!events.some((e) => e.kind === "agent_settled"));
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

test("kill() alone keeps the same session dir (in-phase crash recovery resumes)", async () => {
  await withScenario("happy", async () => {
    const b = fakeBuilder("happy");
    await b.start("phase 1");
    const first = (await b.status()).state as { sessionDir: string };

    // A policy respawn within a phase kills but does NOT rotate — the next
    // spawn must resume the SAME session dir so in-phase work isn't lost.
    await b.kill();
    await b.start("phase 1, after crash");
    const afterKill = (await b.status()).state as { sessionDir: string };

    assert.equal(afterKill.sessionDir, first.sessionDir);
    await b.kill();
  });
});

test("freshSession() rotates the session dir so a new phase starts with no prior context", async () => {
  await withScenario("happy", async () => {
    const b = fakeBuilder("happy");
    await b.start("phase 1");
    const phase1 = (await b.status()).state as { sessionDir: string };

    // New phase: fresh builder, fresh session dir.
    await b.freshSession();
    await b.start("phase 2");
    const phase2 = (await b.status()).state as { sessionDir: string };

    assert.notEqual(phase2.sessionDir, phase1.sessionDir);
    assert.ok(phase1.sessionDir.length > 0 && phase2.sessionDir.length > 0);
    await b.kill();
  });
});
