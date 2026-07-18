// Imperative shell. Registers the spec_load + four builder tools and the
// /spec-check human command, and keeps the TUI widget in sync by calling
// ctx.ui.setWidget(renderWidget(...)) on every state transition. Checkpoint
// outcomes are persisted with pi.appendEntry (the audit trail).
//
// Every tool's execute() returns the pi ToolResult shape via toolResult():
// { content: [{ type: "text", text }], details }. Returning a bare object
// crashes pi's result renderer.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext, ToolResult } from "../pi-types.ts";
import { guardBashCommand } from "../core/bash-guard.ts";
import { parseSpec, type Spec, type Checkpoint } from "../core/spec.ts";
import { transition, type RunState } from "../core/state.ts";
import { decide, type FailureKind } from "../core/policy.ts";
import { digest } from "../core/digest.ts";
import { renderWidgetPanels, type CheckpointOutcome, type BuilderInfo } from "../core/render.ts";
import { foldActivity, emptyActivity, renderActivity, type BuilderActivity } from "../core/activity.ts";
import { createBuilder, ProcessExitedError, TimeoutError, type BuilderHandle } from "./builder.ts";
import type { BuilderEvent } from "../core/rpc.ts";

const BUILDER_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes per tranche
const WIDGET_KEY = "pi-orchestrator";
// Don't repaint the widget more than this often while events stream — a busy
// builder emits many deltas per second and we don't need every one on screen.
const WIDGET_THROTTLE_MS = 250;
// Warn once if the builder goes silent this long during a live turn (may be
// stalled, or legitimately compacting).
const STALL_WARN_MS = 5 * 60 * 1000; // 5 minutes

// Build the tool-result shape pi requires: `text` is what the LLM reads and
// what the TUI renders; `details` carries the structured payload. Returning a
// bare object instead crashes pi's result renderer.
function toolResult(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: "text", text }], details };
}

interface RunContext {
  spec: Spec;
  state: RunState;
  outcomes: Map<string, CheckpointOutcome>;
  builder: BuilderHandle;
  activity: BuilderActivity;
  // Set when a human runs /inspect (or f9) so the next builder_run/message
  // result tells the orchestrator the turn was interrupted, not that the
  // builder finished. Cleared when a new tranche starts.
  interrupted: boolean;
  // Builder model's context window, cached from get_state (it doesn't change
  // during a run). Lets the fast live-paint path compute ctx % without an async
  // get_state on every event.
  builderContextWindow?: number;
}

export function registerAll(pi: ExtensionAPI): void {
  let run: RunContext | null = null;

  // Enforce "no implementation from the orchestrator" structurally. pi's
  // --tools allowlist keeps write/edit away, but bash is needed for validation
  // and `cat > file` slips right through it. This hook vetoes any bash command
  // that isn't a recognized validation/read command before it runs, and records
  // the attempt in the audit trail.
  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash") return;
    const command = typeof event.input.command === "string" ? event.input.command : "";
    const decision = guardBashCommand(command);
    if (decision.allowed) return;
    pi.appendEntry("pi-orchestrator-bash-blocked", { command, reason: decision.reason, atMs: Date.now() });
    return { block: true, reason: decision.reason };
  });

  function outcomesArray(r: RunContext): CheckpointOutcome[] {
    return r.spec.checkpoints.map(
      (c) => r.outcomes.get(c.id) ?? { id: c.id, status: "pending" as const, attempts: 0 },
    );
  }

  // Read-and-clear the human-interrupt flag: true exactly once after /inspect
  // fired, so the builder_run/message that unblocked can report it.
  function takeInterrupted(r: RunContext): boolean {
    if (!r.interrupted) return false;
    r.interrupted = false;
    return true;
  }

  // Human "pause & inspect": the orchestrator is blocked inside builder_run
  // while the builder churns (e.g. a runaway edit loop). pi still processes
  // input during tool execution (verified), so /inspect and the f9 shortcut
  // can fire. This aborts the builder's current turn — which unblocks the
  // waiting builder_run so the orchestrator regains control and can remediate —
  // and shows what the builder was last doing.
  async function inspectBuilder(notify: (msg: string) => void): Promise<void> {
    if (!run) {
      notify("pi-orchestrator: no active run to inspect.");
      return;
    }
    const before = renderActivity(run.activity, Date.now());
    await run.builder.interrupt();
    run.interrupted = true;
    const lines = [
      "pi-orchestrator: builder interrupted by /inspect — control returns to the orchestrator.",
      ...(before.length ? ["Last builder activity:", ...before] : ["(no builder activity recorded yet)"]),
    ];
    notify(lines.join("\n"));
    pi.appendEntry("pi-orchestrator-inspect", { atMs: Date.now(), activity: run.activity });
  }

  pi.registerCommand("inspect", {
    description: "Pause the running builder and show what it's doing — control returns to the orchestrator to remediate.",
    async handler(_args: string, ctx: ExtensionCommandContext) {
      await inspectBuilder((m) => ctx.ui.notify(m));
    },
  });

  // f9: keyboard backup for /inspect (function keys can be fiddly on macOS, so
  // the slash command is the primary path).
  pi.registerShortcut("f9", {
    description: "Pause & inspect the running builder (same as /inspect).",
    async handler(ctx: ExtensionContext) {
      await inspectBuilder((m) => ctx.ui.notify(m));
    },
  });

  // Build the widget as a pi-tui Component so setWidget hands us the real
  // terminal width in render() — needed to split the two half-width panels.
  // The snapshot is captured now; render() only lays it out for the width.
  function paintWidget(
    ctx: ExtensionContext,
    state: RunState,
    spec: Spec,
    outcomes: CheckpointOutcome[],
    info: BuilderInfo,
    activity: BuilderActivity,
  ): void {
    const atMs = Date.now();
    // Orchestrator's own context %: pi computes it for us (null right after a
    // compaction, before the next response).
    const orchPct = ctx.getContextUsage?.()?.percent ?? undefined;
    ctx.ui.setWidget(
      WIDGET_KEY,
      () => ({
        render: (width: number) =>
          renderWidgetPanels(state, spec.checkpoints, outcomes, info, atMs, width, activity, orchPct ?? undefined),
        // pi's Component requires invalidate() — called on theme change / forced
        // re-render. Our render is stateless (recomputed from the snapshot each
        // call), so there's no cache to drop; a no-op satisfies the contract.
        // (The real pi-tui type surfaced this: our old factory omitted it.)
        invalidate: () => {},
      }),
      { placement: "aboveEditor" },
    );
  }

  async function refreshWidget(r: RunContext, ctx: ExtensionContext): Promise<void> {
    const info: BuilderInfo = await builderInfo(r);
    paintWidget(ctx, r.state, r.spec, outcomesArray(r), info, r.activity);
  }

  // Builder ctx %: last message's input tokens (usage.input, tracked in
  // activity from message_end) / model contextWindow — the true CURRENT
  // occupancy, which stays correct across compaction (a cumulative token total
  // would not). Undefined until we know both numbers.
  function computeBuilderPct(activity: BuilderActivity, window: number | undefined): number | undefined {
    const input = activity.lastInputTokens;
    if (typeof window !== "number" || window <= 0 || typeof input !== "number") return undefined;
    return Math.round((input / window) * 100);
  }

  async function builderInfo(r: RunContext): Promise<BuilderInfo> {
    const s = await r.builder.status();
    if (!s.alive) return { alive: false };
    const data = s.state as { messageCount?: number; model?: { contextWindow?: number } } | undefined;
    // Cache the window (stable during a run) so the fast live-paint path can
    // compute ctx % without an async get_state per event.
    if (typeof data?.model?.contextWindow === "number") r.builderContextWindow = data.model.contextWindow;
    return {
      alive: true,
      turn: data?.messageCount,
      contextPct: computeBuilderPct(r.activity, r.builderContextWindow),
    };
  }

  function setOutcome(r: RunContext, id: string, status: CheckpointOutcome["status"], attempts: number): void {
    r.outcomes.set(id, { id, status, attempts });
    pi.appendEntry("pi-orchestrator-checkpoint", { id, status, attempts, atMs: Date.now() });
  }

  function classifyFailure(err: unknown): FailureKind {
    if (err instanceof TimeoutError) return "timeout";
    if (err instanceof ProcessExitedError) return "process_exit";
    return "tool_error";
  }

  async function runCheckpoint(
    r: RunContext,
    checkpoint: Checkpoint,
    task: string,
    ctx: ExtensionContext,
  ): Promise<{ digestText: string; events: BuilderEvent[] }> {
    let attempt = 1;
    for (;;) {
      setOutcome(r, checkpoint.id, "active", attempt);
      await refreshWidget(r, ctx);
      try {
        if (attempt === 1) {
          // Fresh builder per phase: each checkpoint starts from a clean
          // session with NO context carried over from prior checkpoints. This
          // is the whole point of the orchestrator/builder split — the builder
          // stays cheap and on-task instead of dragging every prior tranche's
          // transcript forward. Remediation *within* a phase (attempt > 1) uses
          // send(), which keeps the builder's context so it can fix its work.
          await r.builder.freshSession();
          await r.builder.start(task);
        } else {
          await r.builder.send(task);
        }
        const events = await r.builder.waitForEnd(BUILDER_TIMEOUT_MS);
        return { digestText: digest(events), events };
      } catch (err) {
        const kind = classifyFailure(err);
        const decision = decide(kind, attempt);
        if (decision.kind === "nudge") {
          attempt += 1;
          task = decision.message;
          continue;
        }
        if (decision.kind === "respawn") {
          await r.builder.kill();
          attempt += 1;
          continue;
        }
        setOutcome(r, checkpoint.id, "failed", attempt);
        r.state = transition(r.state, {
          kind: "gave_up",
          reason: decision.kind === "give_up" ? decision.reason : decision.summary,
        });
        await refreshWidget(r, ctx);
        throw new Error(`checkpoint "${checkpoint.id}" failed: ${kind} (attempt ${attempt})`);
      }
    }
  }

  pi.registerTool({
    name: "builder_run",
    label: "Run builder tranche",
    description:
      "Send a checkpoint's requirements to the builder agent and block until it finishes or fails. " +
      "Spawns the builder if it is not already running. Returns a compact digest of what the builder did.",
    parameters: {
      type: "object",
      properties: {
        checkpoint_id: { type: "string", description: "The checkpoint id from the currently loaded spec to run." },
        context_files: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra file paths to mention to the builder for context.",
        },
      },
      required: ["checkpoint_id"],
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!run) throw new Error("no spec is loaded — call the spec_load tool first, then start a run");
      const p = params as { checkpoint_id: string; context_files?: string[] };
      const checkpoint = run.spec.checkpoints.find((c) => c.id === p.checkpoint_id);
      if (!checkpoint) throw new Error(`unknown checkpoint id "${p.checkpoint_id}"`);

      if (run.state.kind === "idle") {
        run.state = transition(run.state, { kind: "run_started", checkpointId: checkpoint.id, nowMs: Date.now() });
      }

      const contextNote = p.context_files?.length ? `\n\nRelevant files: ${p.context_files.join(", ")}` : "";
      const task = `Goal: ${checkpoint.goal}\n\nRequirements:\n${checkpoint.requirements}${contextNote}`;

      const result = await runCheckpoint(run, checkpoint, task, ctx);
      run.state = transition(run.state, { kind: "builder_claimed_done" });
      await refreshWidget(run, ctx);
      if (takeInterrupted(run)) {
        return toolResult(
          `Builder for checkpoint "${checkpoint.id}" was INTERRUPTED by a human (/inspect) — it did not finish on its own, and may have been stuck (e.g. a repeated tool loop). Review the activity below, then decide: send a corrective builder_message, or builder_kill + builder_run to restart the checkpoint fresh.\n\n${result.digestText}`,
          { checkpointId: checkpoint.id, interrupted: true, digest: result.digestText },
        );
      }
      return toolResult(
        `Builder finished checkpoint "${checkpoint.id}". Now run its validation commands to accept or remediate.\n\n${result.digestText}`,
        { checkpointId: checkpoint.id, digest: result.digestText },
      );
    },
  });

  pi.registerTool({
    name: "builder_message",
    label: "Message builder",
    description: "Send a follow-up message into the current builder session (e.g. remediation instructions).",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!run) throw new Error("no active run");
      const p = params as { text: string };
      await run.builder.send(p.text);
      const events = await run.builder.waitForEnd(BUILDER_TIMEOUT_MS);
      await refreshWidget(run, ctx);
      const d = digest(events);
      if (takeInterrupted(run)) {
        return toolResult(
          `Builder was INTERRUPTED by a human (/inspect) mid-response — it did not finish. Review the activity below and decide how to proceed.\n\n${d}`,
          { interrupted: true, digest: d },
        );
      }
      return toolResult(`Builder responded. Re-run validation.\n\n${d}`, { digest: d });
    },
  });

  pi.registerTool({
    name: "builder_status",
    label: "Builder status",
    description: "Report whether the builder is alive, its current turn, and context usage.",
    parameters: { type: "object", properties: {} },
    async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
      const info = run ? await builderInfo(run) : { alive: false };
      const text = info.alive
        ? `Builder alive${info.turn !== undefined ? `, turn ${info.turn}` : ""}${info.contextPct !== undefined ? `, ctx ${info.contextPct}%` : ""}.`
        : "Builder not running.";
      return toolResult(text, { ...info });
    },
  });

  pi.registerTool({
    name: "builder_kill",
    label: "Kill builder",
    description: "Hard-reset the builder. The next builder_run starts a fresh session.",
    parameters: { type: "object", properties: {} },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      if (!run) return toolResult("No active run; nothing to kill.");
      await run.builder.kill();
      await refreshWidget(run, ctx);
      return toolResult("Builder killed. The next builder_run starts a fresh session.");
    },
  });

  // Shared load logic for both the spec_load tool (model-callable) and the
  // /spec-check command (human-callable). Returns a structured result;
  // callers decide how to surface it (tool return value vs. UI notify).
  type LoadResult =
    | { ok: false; error: string }
    | { ok: false; violations: { line: number; message: string }[]; path: string }
    | { ok: true; name: string; checkpoints: Checkpoint[] };

  async function loadSpec(path: string, ctx: ExtensionContext): Promise<LoadResult> {
    if (!path) return { ok: false, error: "no spec path given" };

    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (err) {
      return { ok: false, error: `cannot read ${path}: ${(err as Error).message}` };
    }

    const result = parseSpec(text);
    if (!result.ok) {
      return { ok: false, violations: result.violations, path };
    }

    const builder = createBuilder({
      cwd: ctx.cwd,
      sessionFile: join(ctx.cwd, ".pi", "orchestrator-builder-session"),
    });
    run = {
      spec: result.spec,
      state: { kind: "idle" },
      outcomes: new Map(),
      builder,
      activity: emptyActivity(Date.now()),
      interrupted: false,
    };

    // Live builder view: fold each streamed event into the activity snapshot
    // and repaint the widget (throttled) so the TUI shows the builder's recent
    // tool log and streamed text mid-run — not just a post-hoc digest. This is
    // a pure-data push (no async get_state); events flowing implies alive.
    let lastPaintMs = 0;
    const livePaint = () => {
      const r = run;
      if (!r) return;
      // Fast path: no async get_state. ctx % uses the cached window (populated
      // by the transition-time refreshWidget's builderInfo).
      const info: BuilderInfo = { alive: true, contextPct: computeBuilderPct(r.activity, r.builderContextWindow) };
      paintWidget(ctx, r.state, r.spec, outcomesArray(r), info, r.activity);
    };

    // Stall watchdog: if the builder emits no events for STALL_WARN_MS during a
    // live turn, warn once (the builder may be genuinely stuck — or just
    // compacting, which is legitimately quiet). Re-arms when events resume, so
    // a stall-then-recover doesn't spam and a later stall still warns.
    let lastEventMs = Date.now();
    let stallWarned = false;

    // Heartbeat: every second while the builder is running, repaint the widget
    // (so the per-entry "(Ns)" ages tick — without this the age froze between
    // events, the "0s never updates" bug) and check the stall watchdog.
    let tick: ReturnType<typeof setInterval> | null = null;
    const stopTick = () => {
      if (tick) {
        clearInterval(tick);
        tick = null;
      }
    };
    const onTick = () => {
      livePaint();
      const silentMs = Date.now() - lastEventMs;
      if (!stallWarned && silentMs >= STALL_WARN_MS) {
        stallWarned = true;
        const mins = Math.round(silentMs / 60000);
        const msg = `pi-orchestrator: builder silent ${mins}m — it may be stalled or compacting. Consider builder_status, or builder_kill + builder_run to reset.`;
        ctx.ui.notify(msg);
        pi.appendEntry("pi-orchestrator-builder-stall", { silentMs, atMs: Date.now() });
      }
    };
    const startTick = () => {
      if (tick) return;
      tick = setInterval(onTick, 1000);
      if (typeof tick.unref === "function") tick.unref(); // don't keep the process alive
    };

    builder.onEvent((event) => {
      const r = run;
      if (!r) return;
      const now = Date.now();
      r.activity = foldActivity(r.activity, event, now);
      lastEventMs = now;
      stallWarned = false; // events flowing again — re-arm the watchdog

      // agent_settled (or a terminal agent_end) is the real end of the turn —
      // an agent_end with willRetry means pi auto-retries, so the tick keeps
      // running through it. Only stop the heartbeat when the turn truly settles.
      const isTerminal =
        event.kind === "agent_settled" || (event.kind === "agent_end" && event.willRetry === false);
      if (event.kind === "agent_start") startTick();
      if (isTerminal) stopTick();

      if (now - lastPaintMs < WIDGET_THROTTLE_MS && !isTerminal) return;
      lastPaintMs = now;
      livePaint();
    });

    await refreshWidget(run, ctx);
    return { ok: true, name: result.spec.name, checkpoints: result.spec.checkpoints };
  }

  // Model-callable: the orchestrator loads a spec itself (the /spec-check
  // slash command is human-only and the model cannot trigger it).
  pi.registerTool({
    name: "spec_load",
    label: "Load spec",
    description:
      "Parse and load an implementation spec so a run can begin. Required before any builder_* tool. " +
      "Returns the spec name and its checkpoints (id, goal, and the validation commands you must run to " +
      "accept each checkpoint), or the grammar violations if the spec is invalid.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the spec .md file, relative to the working directory." },
      },
      required: ["path"],
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = params as { path: string };
      const res = await loadSpec(p.path.trim(), ctx);
      if (!res.ok) {
        if ("violations" in res) {
          const lines = res.violations.map((v) => `  ${res.path}:${v.line}: ${v.message}`);
          return toolResult(
            `Spec NOT loaded — ${res.violations.length} grammar violation(s). Fix the spec before running:\n${lines.join("\n")}`,
            { loaded: false, violations: lines },
          );
        }
        return toolResult(`Spec NOT loaded: ${res.error}`, { loaded: false, error: res.error });
      }
      const checkpoints = res.checkpoints.map((c) => ({ id: c.id, goal: c.goal, validation: c.validation }));
      const rendered = checkpoints
        .map((c, i) => `${i + 1}. ${c.id} — ${c.goal}\n   validation:\n${c.validation.map((v) => `     $ ${v}`).join("\n")}`)
        .join("\n");
      return toolResult(
        `Loaded "${res.name}" — ${checkpoints.length} checkpoint(s). Run them in order; run each one's validation commands to accept it.\n\n${rendered}`,
        { loaded: true, name: res.name, checkpoints },
      );
    },
  });

  pi.registerCommand("spec-check", {
    description: "Parse a spec file and load it for the orchestrator, or report grammar violations.",
    async handler(args: string, ctx: ExtensionCommandContext) {
      const path = args.trim();
      if (!path) {
        ctx.ui.notify("usage: /spec-check <path/to/spec.md>");
        return;
      }
      const res = await loadSpec(path, ctx);
      if (!res.ok) {
        if ("violations" in res) {
          ctx.ui.notify(
            `${res.path}: ${res.violations.length} violation(s):\n` +
              res.violations.map((v) => `  ${res.path}:${v.line}: ${v.message}`).join("\n"),
          );
        } else {
          ctx.ui.notify(res.error);
        }
        return;
      }
      ctx.ui.notify(`loaded ${res.name} — ${res.checkpoints.length} checkpoint(s)`);
    },
  });
}
