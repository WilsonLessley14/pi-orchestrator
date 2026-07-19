// Imperative shell. Child-process management for the `pi --mode rpc` builder.
// All framing goes through core/rpc.ts; all failure reactions go through
// core/policy.ts. No decision logic lives here — this file only spawns,
// writes, reads, and buffers.

import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Writable, Readable } from "node:stream";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { encodeCommand, parseEventLine, type BuilderEvent, type Command } from "../core/rpc.ts";

export interface BuilderHandle {
  /** Send the tranche prompt. Spawns the child if not running. */
  start(task: string): Promise<void>;
  /** Follow-up message into the same session. */
  send(text: string): Promise<void>;
  /**
   * Start a genuinely fresh builder for a new phase: kill the current child
   * and rotate to a new session dir, so the next start() has NO context from
   * prior checkpoints. Respawning against the same dir would resume (rehydrate)
   * the old session, so a fresh phase requires a new dir — that's what this
   * does. Use this at the start of each checkpoint; use send() for remediation
   * *within* a checkpoint (which must keep the builder's context).
   */
  freshSession(): Promise<void>;
  /**
   * Subscribe to every parsed event as it arrives (live, before agent_end),
   * so the shell can surface the builder's activity in the widget mid-run.
   * Returns an unsubscribe fn. Handlers must not throw.
   */
  onEvent(handler: (event: BuilderEvent) => void): () => void;
  /**
   * Human interrupt: abort the builder's current turn and make an in-flight
   * waitForEnd resolve early. Returns the events seen this turn. Used by
   * /inspect + the f9 shortcut to break a stuck builder.
   */
  interrupt(): Promise<BuilderEvent[]>;
  /** Liveness + get_state snapshot. */
  status(): Promise<{ alive: boolean; state?: unknown }>;
  /** Block until agent_end; reject on timeout or process exit. */
  waitForEnd(timeoutMs: number): Promise<BuilderEvent[]>;
  /** Hard stop. Next start() begins a fresh session. */
  kill(): Promise<void>;
}

export interface SpawnOptions {
  cwd: string;
  /** Session file path — respawning with the same file resumes the session. */
  sessionFile: string;
  piBin?: string;
  /**
   * Extra pi args appended after `--mode rpc` (before `--session-dir`). Used to
   * deny the orchestrator's agent-spawning tools on worker agents (see
   * WORKER_EXCLUDED_TOOLS) so a worker can't spin up itself or a sibling.
   * Skills/extensions stay enabled — this is a targeted tool denylist.
   */
  extraArgs?: string[];
  /**
   * Environment for the child process. Used to mark worker children with
   * WORKER_ENV_FLAG so the auto-loaded extension skips orchestrator-only wiring
   * (e.g. the read-only bash-guard, which must NOT apply to a builder). Defaults
   * to the parent process env when omitted.
   */
  env?: NodeJS.ProcessEnv;
  /**
   * Test hook: prefix args placed before the always-appended
   * `--session-dir <sessionDir>`. Defaults to `["--mode", "rpc"]`. The
   * session-dir is appended by the builder (not part of this override) so
   * freshSession()'s rotation always reaches the child.
   */
  spawnArgv?: string[];
  spawnCommand?: string;
}

class ProcessExitedError extends Error {
  code: number | null;
  constructor(code: number | null) {
    super(`builder process exited (code ${code ?? "null"})`);
    this.code = code;
  }
}

class TimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`timed out waiting for agent_end after ${timeoutMs}ms`);
  }
}

export { ProcessExitedError, TimeoutError };

export function createBuilder(opts: SpawnOptions): BuilderHandle {
  let child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  let rl: ReturnType<typeof createInterface> | null = null;
  let exited: { code: number | null } | null = null;
  let sinceLastPrompt: BuilderEvent[] = [];
  // Set by interrupt() to make an in-flight waitForEnd resolve early (a human
  // hit /inspect). Cleared at the start of each turn (start/send).
  let interruptRequested = false;
  const pendingResponses = new Map<string, (ev: Extract<BuilderEvent, { kind: "response" }>) => void>();
  const eventSubscribers = new Set<(event: BuilderEvent) => void>();

  // The active session dir. freshSession() rotates this to a new unique path so
  // a respawn starts empty instead of resuming the previous checkpoint's
  // session. Starts at opts.sessionFile for the first phase.
  let sessionDir = opts.sessionFile;

  function ensureSpawned(): ChildProcessByStdio<Writable, Readable, null> {
    if (child && !exited) return child;

    exited = null;
    sinceLastPrompt = [];
    const command = opts.spawnCommand ?? opts.piBin ?? "pi";
    const prefixArgs = opts.spawnArgv ?? ["--mode", "rpc"];
    const argv = [...prefixArgs, ...(opts.extraArgs ?? []), "--session-dir", sessionDir];
    const proc = spawn(command, argv, {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "inherit"],
      env: opts.env ?? process.env,
    });

    const lineReader = createInterface({ input: proc.stdout, terminal: false });
    lineReader.on("line", (line) => {
      if (child !== proc) return; // stale handler from a respawned/killed process
      const ev = parseEventLine(line);
      if (ev === null) return;
      sinceLastPrompt.push(ev);
      for (const sub of eventSubscribers) sub(ev);
      if (ev.kind === "response") {
        const resolve = pendingResponses.get(ev.id);
        if (resolve) {
          pendingResponses.delete(ev.id);
          resolve(ev);
        }
      }
    });

    proc.on("exit", (code) => {
      if (child !== proc) return; // stale handler from a respawned/killed process
      exited = { code };
    });

    child = proc;
    rl = lineReader;
    return proc;
  }

  function write(cmd: Command) {
    const proc = ensureSpawned();
    proc.stdin.write(encodeCommand(cmd) + "\n");
  }

  async function start(task: string): Promise<void> {
    sinceLastPrompt = [];
    interruptRequested = false;
    write({ kind: "prompt", id: randomUUID(), text: task });
  }

  async function send(text: string): Promise<void> {
    sinceLastPrompt = [];
    interruptRequested = false;
    // Use `prompt`, NOT `steer`. In pi's RPC, `steer` interrupts an
    // *in-progress* turn and is a no-op when the builder is idle. Every caller
    // of send() (remediation, follow-up) targets an idle builder — its prior
    // turn already ended (waitForEnd resolved on agent_end). Sending `steer`
    // here started no turn: no inference, no memory use, and waitForEnd then
    // blocked the full timeout waiting for an agent_end that never came.
    write({ kind: "prompt", id: randomUUID(), text });
  }

  // Human-triggered pause: abort the builder's current turn and make any
  // in-flight waitForEnd resolve early. Used by the /inspect command + f9
  // shortcut when the builder is stuck (e.g. a runaway edit loop). Returns the
  // events observed this turn so the caller can show what it was doing.
  async function interrupt(): Promise<BuilderEvent[]> {
    if (child && !exited) {
      write({ kind: "abort", id: randomUUID() });
    }
    interruptRequested = true;
    return sinceLastPrompt.slice();
  }

  async function status(): Promise<{ alive: boolean; state?: unknown }> {
    if (!child || exited) return { alive: false };

    const id = randomUUID();
    const state = await new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        pendingResponses.delete(id);
        resolve(undefined);
      }, 5000);
      pendingResponses.set(id, (ev) => {
        clearTimeout(timer);
        resolve(ev.data);
      });
      write({ kind: "get_state", id });
    });

    return { alive: !exited, state };
  }

  // The turn is truly done at agent_settled, OR at an agent_end that is NOT
  // going to auto-retry. A plain agent_end with willRetry:true (e.g. after an
  // overflow compaction) is a mid-turn checkpoint — pi starts another run — so
  // resolving on it would return before the builder is actually finished, and
  // waiting only for agent_end could hang if the definitive signal is
  // agent_settled. Keying off this predicate handles both.
  function isTurnEnd(e: BuilderEvent): boolean {
    return e.kind === "agent_settled" || (e.kind === "agent_end" && e.willRetry === false);
  }

  async function waitForEnd(timeoutMs: number): Promise<BuilderEvent[]> {
    const alreadySeen = sinceLastPrompt.findIndex(isTurnEnd);
    if (alreadySeen !== -1) {
      return sinceLastPrompt.slice(0, alreadySeen + 1);
    }

    return new Promise<BuilderEvent[]>((resolve, reject) => {
      const proc = child;
      if (!proc) {
        reject(new Error("builder has not been started"));
        return;
      }

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new TimeoutError(timeoutMs));
      }, timeoutMs);

      const onExit = (code: number | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new ProcessExitedError(code));
      };
      proc.once("exit", onExit);

      const interval = setInterval(() => {
        if (settled) return;
        // Human interrupt (/inspect): resolve early with everything seen so
        // far, so the orchestrator unblocks and can inspect/remediate even
        // though the builder never reached a terminal event (e.g. a runaway
        // edit loop). abort was already sent by interrupt().
        if (interruptRequested) {
          settled = true;
          cleanup();
          resolve(sinceLastPrompt.slice());
          return;
        }
        const idx = sinceLastPrompt.findIndex(isTurnEnd);
        if (idx !== -1) {
          settled = true;
          cleanup();
          resolve(sinceLastPrompt.slice(0, idx + 1));
        }
      }, 20);

      function cleanup() {
        clearTimeout(timer);
        clearInterval(interval);
        proc?.removeListener("exit", onExit);
      }
    });
  }

  async function kill(): Promise<void> {
    rl?.close();
    rl = null;
    const proc = child;
    // Detach shared state now so any stale handlers on `proc` no-op (they guard
    // on `child !== proc`), but DON'T abandon the process reference until it has
    // actually exited — otherwise a pi that ignores SIGTERM leaks (this caused a
    // reviewer-process leak: freshSession -> kill -> respawn, N times).
    child = null;
    exited = null;
    sinceLastPrompt = [];
    pendingResponses.clear();

    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(hard);
        resolve();
      };
      proc.once("exit", finish);
      try {
        proc.stdin.end();
      } catch {
        // stdin may already be closed
      }
      proc.kill("SIGTERM");
      // Escalate to SIGKILL if it hasn't exited promptly (pi can ignore/trap
      // SIGTERM). SIGKILL can't be caught, so the process is guaranteed to die.
      const hard = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 2000);
      if (typeof hard.unref === "function") hard.unref();
    });
  }

  function onEvent(handler: (event: BuilderEvent) => void): () => void {
    eventSubscribers.add(handler);
    return () => eventSubscribers.delete(handler);
  }

  async function freshSession(): Promise<void> {
    await kill();
    // Rotate to a new unique session dir under the base path so the next
    // spawn cannot resume the just-killed session. `${base}-<uuid>` keeps all
    // phase sessions co-located under the configured directory.
    sessionDir = `${opts.sessionFile}-${randomUUID()}`;
  }

  return { start, send, freshSession, onEvent, interrupt, status, waitForEnd, kill };
}
