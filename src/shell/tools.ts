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
import { extractVerdict } from "../core/verdict.ts";
import { builderClaimedDone } from "../core/completion.ts";
import { runValidation, formatFailures } from "./validate.ts";
import { renderWidgetPanels, type CheckpointOutcome, type BuilderInfo, type WidgetModel } from "../core/render.ts";
import { foldActivity, renderActivity, type BuilderActivity } from "../core/activity.ts";
import { createBuilder, ProcessExitedError, TimeoutError } from "./builder.ts";
import {
  makeSlot,
  workerExcludeArgs,
  workerEnv,
  isWorkerProcess,
  workerThinking,
  thinkingArgs,
  type AgentSlot,
  type AgentRole,
  type ThinkingLevel,
} from "./agent-slot.ts";
import { newBudget, chargeEdit, type EditBudget } from "../core/edit-cap.ts";
import type { BuilderEvent } from "../core/rpc.ts";

const BUILDER_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes per tranche
const WIDGET_KEY = "pi-orchestrator";
// Don't repaint the widget more than this often while events stream — a busy
// builder emits many deltas per second and we don't need every one on screen.
const WIDGET_THROTTLE_MS = 250;
// Warn once if the builder goes silent this long during a live turn (may be
// stalled, or legitimately compacting).
const STALL_WARN_MS = 5 * 60 * 1000; // 5 minutes
// The reviewer may make MINOR edits; past this many cumulative lines
// written/edited in a checkpoint, its turn is aborted and handed back to the
// orchestrator (the fix is bigger than "minor" — send it to a builder).
const REVIEWER_EDIT_CAP_LINES = 40;
// The builder settles its turn whenever the model yields — often mid-work. The
// completion gate (see below) nudges it to keep going when it hasn't claimed
// DONE, or when the validation commands still fail. Bound the nudges so a
// builder that can't finish doesn't loop forever — after this many, hand what
// exists to the reviewer (which will FAIL it) rather than spin.
const BUILDER_COMPLETION_NUDGES = 3;

// Build the tool-result shape pi requires: `text` is what the LLM reads and
// what the TUI renders; `details` carries the structured payload. Returning a
// bare object instead crashes pi's result renderer.
function toolResult(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: "text", text }], details };
}

interface RunContext {
  spec: Spec;
  /** Path to the loaded spec .md, so the reviewer can be pointed at it (rather
   * than fed a big diff — these are small local models). */
  specPath: string;
  state: RunState;
  outcomes: Map<string, CheckpointOutcome>;
  // Supervised agents keyed by role (builder today; reviewer slots in later).
  // Each AgentSlot bundles its handle + live activity + context window +
  // interrupt flag, so the widget, /inspect, and telemetry are agent-uniform.
  agents: Map<AgentRole, AgentSlot>;
  // Which agent is currently executing a *_run (and therefore the one the
  // widget highlights and /inspect targets). null between runs (orchestrator's
  // turn). Exactly one agent runs at a time — they time-share the model.
  activeRole: AgentRole | null;
  // Thinking level per role, fixed at load (see workerThinking).
  thinking: Record<"orchestrator" | AgentRole, ThinkingLevel>;
}

// The builder slot always exists (created at load). Helper to fetch it.
function builderSlot(r: RunContext): AgentSlot {
  const s = r.agents.get("builder");
  if (!s) throw new Error("builder slot missing — spec not loaded");
  return s;
}

// The currently-active agent slot, if any (the one blocking the orchestrator).
function activeSlot(r: RunContext): AgentSlot | null {
  return r.activeRole ? (r.agents.get(r.activeRole) ?? null) : null;
}

export function registerAll(pi: ExtensionAPI): void {
  let run: RunContext | null = null;
  // Set on session_shutdown. pi invalidates our ctx then (and exits after a
  // failed turn in print mode), but worker events and the heartbeat keep
  // firing; touching the stale ctx from those callbacks threw uncaught and
  // crashed the process. After shutdown we paint nothing and stop the workers.
  let disposed = false;

  // Reviewer edit-cap state (reset per reviewer_run). The reviewer runs in its
  // own process so we can't block its edits — we accumulate write/edit lines
  // from its event stream and abort it when it exceeds the budget.
  let reviewerBudget: EditBudget = newBudget(REVIEWER_EDIT_CAP_LINES);
  let reviewerCapTripped = false;
  let reviewerLastPaint = 0;

  // Enforce "no implementation from the orchestrator" structurally. pi's
  // --tools allowlist keeps write/edit away, but bash is needed for validation
  // and `cat > file` slips right through it. This hook vetoes any bash command
  // that isn't a recognized validation/read command before it runs, and records
  // the attempt in the audit trail.
  //
  // ORCHESTRATOR ONLY. The extension auto-loads in every pi process, including
  // the builder/reviewer workers. The read-only bash policy is an orchestrator
  // rule — a BUILDER must run `cargo build` / `just lint` to verify its own
  // work. Registering this guard in a worker blocked its build commands, so it
  // edited blind and rationalized the restriction as if it were the orchestrator.
  // Workers set WORKER_ENV_FLAG (see agent-slot.ts); skip the guard there.
  if (!isWorkerProcess()) {
    pi.on("session_shutdown", async () => {
      disposed = true;
      const r = run;
      run = null;
      if (!r) return;
      await Promise.allSettled([...r.agents.values()].map((slot) => slot.handle.kill()));
    });

    pi.on("tool_call", (event) => {
      if (event.toolName !== "bash") return;
      const command = typeof event.input.command === "string" ? event.input.command : "";
      const decision = guardBashCommand(command);
      if (decision.allowed) return;
      pi.appendEntry("pi-orchestrator-bash-blocked", { command, reason: decision.reason, atMs: Date.now() });
      return { block: true, reason: decision.reason };
    });
  }

  function outcomesArray(r: RunContext): CheckpointOutcome[] {
    return r.spec.checkpoints.map(
      (c) => r.outcomes.get(c.id) ?? { id: c.id, status: "pending" as const, attempts: 0 },
    );
  }

  // Read-and-clear a slot's human-interrupt flag: true exactly once after
  // /inspect fired on it, so the *_run/message that unblocked can report it.
  function takeInterrupted(slot: AgentSlot): boolean {
    if (!slot.interrupted) return false;
    slot.interrupted = false;
    return true;
  }

  // Human "pause & inspect": the orchestrator is blocked inside a *_run while an
  // agent churns (e.g. a runaway edit loop). pi still processes input during
  // tool execution (verified), so /inspect and f9 can fire. This aborts the
  // CURRENTLY ACTIVE agent's turn — builder or reviewer — which unblocks the
  // waiting *_run so the orchestrator regains control, and shows what that
  // agent was last doing. Generic over which agent is running.
  async function inspectActiveAgent(notify: (msg: string) => void): Promise<void> {
    const r = run;
    const slot = r ? activeSlot(r) : null;
    if (!r || !slot) {
      notify("pi-orchestrator: no agent is currently running to inspect.");
      return;
    }
    const before = renderActivity(slot.activity, Date.now());
    await slot.handle.interrupt();
    slot.interrupted = true;
    const lines = [
      `pi-orchestrator: ${slot.role} interrupted by /inspect — control returns to the orchestrator.`,
      ...(before.length ? [`Last ${slot.role} activity:`, ...before] : [`(no ${slot.role} activity recorded yet)`]),
    ];
    notify(lines.join("\n"));
    pi.appendEntry("pi-orchestrator-inspect", { atMs: Date.now(), role: slot.role, activity: slot.activity });
  }

  pi.registerCommand("inspect", {
    description: "Pause the running agent (builder or reviewer) and show what it's doing — control returns to the orchestrator.",
    async handler(_args: string, ctx: ExtensionCommandContext) {
      await inspectActiveAgent((m) => ctx.ui.notify(m));
    },
  });

  // f9: keyboard backup for /inspect (function keys can be fiddly on macOS, so
  // the slash command is the primary path).
  pi.registerShortcut("f9", {
    description: "Pause & inspect the running agent (same as /inspect).",
    async handler(ctx: ExtensionContext) {
      await inspectActiveAgent((m) => ctx.ui.notify(m));
    },
  });

  // Synchronous per-agent info for the widget: liveness inferred from being the
  // active agent (events flowing), turn omitted (no async get_state), ctx %
  // from the slot's cached window + last input tokens. The transition-time
  // refreshWidget refreshes the cache via slotInfo (async).
  function slotInfoSync(r: RunContext, slot: AgentSlot): BuilderInfo {
    const alive = r.activeRole === slot.role;
    return { alive, contextPct: computePct(slot.activity, slot.contextWindow) };
  }

  // Build the three-panel widget model and hand it to setWidget as a Component
  // (so render() gets the real terminal width). orchestrator | builder |
  // reviewer, with the non-active panels dimmed. Reviewer panel appears once a
  // reviewer slot exists.
  // Painting is best-effort: it runs from event and timer callbacks, where a
  // throw is uncaught and would kill the run, so a UI failure is swallowed.
  function paintWidget(ctx: ExtensionContext, r: RunContext): void {
    if (disposed) return;
    try {
      paintWidgetUnsafe(ctx, r);
    } catch {
      // ctx went stale or the UI rejected the update; the next paint retries.
    }
  }

  function paintWidgetUnsafe(ctx: ExtensionContext, r: RunContext): void {
    const atMs = Date.now();
    const orchPct = ctx.getContextUsage?.()?.percent ?? undefined;
    const builder = builderSlot(r);
    const reviewer = r.agents.get("reviewer");
    const model: WidgetModel = {
      state: r.state,
      checkpoints: r.spec.checkpoints,
      outcomes: outcomesArray(r),
      orchestratorPct: orchPct ?? undefined,
      activeRole: r.activeRole,
      builder: { info: slotInfoSync(r, builder), activity: builder.activity },
      reviewer: reviewer ? { info: slotInfoSync(r, reviewer), activity: reviewer.activity } : undefined,
    };
    ctx.ui.setWidget(
      WIDGET_KEY,
      () => ({
        render: (width: number) => renderWidgetPanels(model, atMs, width),
        // pi's Component requires invalidate() — called on theme change / forced
        // re-render. Our render is stateless (recomputed from the snapshot each
        // call), so there's no cache to drop; a no-op satisfies the contract.
        invalidate: () => {},
      }),
      { placement: "aboveEditor" },
    );
  }

  async function refreshWidget(r: RunContext, ctx: ExtensionContext): Promise<void> {
    // Refresh the active agent's cached window/turn via async get_state, then
    // paint. When idle (no active agent), refresh the builder's as a default.
    const active = activeSlot(r) ?? builderSlot(r);
    await slotInfo(active);
    paintWidget(ctx, r);
  }

  // Agent ctx %: last message's input tokens (usage.input, tracked in activity
  // from message_end) / model contextWindow — the true CURRENT occupancy, which
  // stays correct across compaction (a cumulative token total would not).
  // Undefined until we know both numbers.
  function computePct(activity: BuilderActivity, window: number | undefined): number | undefined {
    const input = activity.lastInputTokens;
    if (typeof window !== "number" || window <= 0 || typeof input !== "number") return undefined;
    return Math.round((input / window) * 100);
  }

  // Liveness + turn + ctx % for one agent slot (async: queries get_state).
  async function slotInfo(slot: AgentSlot): Promise<BuilderInfo> {
    const s = await slot.handle.status();
    if (!s.alive) return { alive: false };
    const data = s.state as { messageCount?: number; model?: { contextWindow?: number } } | undefined;
    // Cache the window (stable during a run) so the fast live-paint path can
    // compute ctx % without an async get_state per event.
    if (typeof data?.model?.contextWindow === "number") slot.contextWindow = data.model.contextWindow;
    return {
      alive: true,
      turn: data?.messageCount,
      contextPct: computePct(slot.activity, slot.contextWindow),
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

  // Run one agent (slot) through a task with the retry/respawn policy. Agent-
  // generic — the reviewer will drive this the same way the builder does. The
  // caller sets r.activeRole around the call so the widget/inspect know who's
  // live.
  async function runAgentTask(
    r: RunContext,
    slot: AgentSlot,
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
          // Fresh session per phase: each checkpoint starts clean, with NO
          // context carried from prior checkpoints — the whole point of the
          // split (the agent stays cheap and on-task). Remediation within a
          // phase (attempt > 1) uses send(), keeping context to fix its work.
          await slot.handle.freshSession();
          await slot.handle.start(task);
        } else {
          await slot.handle.send(task);
        }
        const events = await slot.handle.waitForEnd(BUILDER_TIMEOUT_MS);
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
          await slot.handle.kill();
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

  // The builder completion gate. runAgentTask returns the moment the builder
  // settles its turn — but a settled turn is NOT a finished checkpoint (local
  // models yield mid-work constantly). So before handing to the reviewer we
  // gate on two signals, nudging the builder back into the SAME session between
  // attempts (send() keeps its context):
  //   1. Sentinel: did it end with "DONE"? If not, it yielded mid-work — tell
  //      it to keep going.
  //   2. Backstop: if it claims DONE, run the validation commands ourselves. If
  //      they fail, feed the failures back so it fixes them.
  // Bounded by BUILDER_COMPLETION_NUDGES; past that we return the last result
  // (the reviewer will catch remaining problems) rather than loop forever.
  // Returns the final events/digest plus how the gate resolved, for the report.
  async function driveBuilderToCompletion(
    r: RunContext,
    slot: AgentSlot,
    checkpoint: Checkpoint,
    first: { digestText: string; events: BuilderEvent[] },
    ctx: ExtensionContext,
  ): Promise<{ digestText: string; events: BuilderEvent[]; gate: "validated" | "no-validation" | "gave-up" }> {
    let result = first;
    for (let nudge = 0; nudge <= BUILDER_COMPLETION_NUDGES; nudge++) {
      // A human /inspect ended the turn early — don't nudge; surface it as-is.
      if (slot.interrupted) return { ...result, gate: "gave-up" };

      if (!builderClaimedDone(result.events)) {
        if (nudge === BUILDER_COMPLETION_NUDGES) return { ...result, gate: "gave-up" };
        result = await runAgentTask(
          r,
          slot,
          checkpoint,
          `You ended your turn without finishing. You have NOT completed checkpoint "${checkpoint.id}" — ` +
            `keep implementing every remaining requirement, do not stop to summarize or ask. When (and only ` +
            `when) every requirement is implemented and the validation commands would pass, end your reply ` +
            `with a line containing exactly the word DONE.`,
          ctx,
        );
        continue;
      }

      // It claims DONE — verify against the objective backstop.
      if (checkpoint.validation.length === 0) return { ...result, gate: "no-validation" };
      const validation = await runValidation(checkpoint.validation, ctx.cwd);
      pi.appendEntry("pi-orchestrator-builder-validation", {
        checkpointId: checkpoint.id,
        ok: validation.ok,
        nudge,
        atMs: Date.now(),
      });
      if (validation.ok) return { ...result, gate: "validated" };

      if (nudge === BUILDER_COMPLETION_NUDGES) return { ...result, gate: "gave-up" };
      result = await runAgentTask(
        r,
        slot,
        checkpoint,
        `You said DONE, but the validation commands still fail. Fix these and continue until they pass, ` +
          `then end with DONE again:\n\n${formatFailures(validation)}`,
        ctx,
      );
    }
    return { ...result, gate: "gave-up" };
  }

  pi.registerTool({
    name: "builder_run",
    label: "Run builder tranche",
    description:
      "STEP 1 of each checkpoint: send a checkpoint's requirements to the builder agent and block " +
      "until it finishes. Spawns the builder if needed. Returns a digest of what it did. After this, " +
      "call reviewer_run for the SAME checkpoint (step 2) — you never validate a checkpoint yourself.",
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
      const validation = checkpoint.validation.map((v) => `  $ ${v}`).join("\n");
      const task =
        `You are the BUILDER for checkpoint "${checkpoint.id}". Your job is to implement this ` +
        `checkpoint's requirements so the code works and satisfies them.\n\n` +
        `Goal: ${checkpoint.goal}\n\n` +
        `Requirements:\n${checkpoint.requirements}${contextNote}\n\n` +
        `The full spec is at ${run.specPath} — read its "## Context" section if you need the domain/` +
        `conventions to build correctly, but don't read more than you need (keep context small).\n\n` +
        `RUN these validation commands yourself with the bash tool as you work, and do not finish until ` +
        `they all pass — they are how your work is judged:\n${validation}\n\n` +
        `Make the validation pass by fixing the ACTUAL problem, not by suppressing it (e.g. do not silence a ` +
        `lint with blanket allow-attributes when the real fix is to use or remove the item).\n\n` +
        `IMPORTANT: implement the FULL scope of this checkpoint. Do not stop early, leave TODOs, stub out ` +
        `functions, or hand back partial work — finish every requirement so the validation commands pass. ` +
        `When (and only when) every requirement is implemented AND the validation commands pass when you run ` +
        `them, end your reply with a line containing exactly the word DONE. If you end your turn without DONE, ` +
        `you will be told to keep going.`;

      const slot = builderSlot(run);
      run.activeRole = "builder"; // widget highlights builder; /inspect targets it
      let result;
      let gate: "validated" | "no-validation" | "gave-up";
      try {
        const first = await runAgentTask(run, slot, checkpoint, task, ctx);
        // A settled turn isn't a finished checkpoint — gate on the DONE sentinel
        // and a validation backstop, nudging the builder until it's actually
        // done (bounded), before handing to the reviewer.
        const driven = await driveBuilderToCompletion(run, slot, checkpoint, first, ctx);
        result = { digestText: driven.digestText, events: driven.events };
        gate = driven.gate;
      } finally {
        run.activeRole = null;
      }
      run.state = transition(run.state, { kind: "builder_claimed_done" });
      await refreshWidget(run, ctx);
      if (takeInterrupted(slot)) {
        return toolResult(
          `Builder for checkpoint "${checkpoint.id}" was INTERRUPTED by a human (/inspect) — it did not finish on its own, and may have been stuck (e.g. a repeated tool loop). Review the activity below, then decide: send a corrective builder_message, or builder_kill + builder_run to restart the checkpoint fresh.\n\n${result.digestText}`,
          { checkpointId: checkpoint.id, interrupted: true, digest: result.digestText },
        );
      }
      if (gate === "gave-up") {
        return toolResult(
          `Builder for "${checkpoint.id}" did NOT reach a confirmed-complete state — after ${BUILDER_COMPLETION_NUDGES} nudges it still hadn't signalled DONE with passing validation. It may be genuinely stuck or the checkpoint may be too large. You can still reviewer_run("${checkpoint.id}") to get findings, but expect a FAIL; consider builder_message with more guidance, or splitting the checkpoint.\n\n${result.digestText}`,
          { checkpointId: checkpoint.id, gate, nextStep: "reviewer_run", digest: result.digestText },
        );
      }
      const gateNote =
        gate === "validated"
          ? `Builder finished "${checkpoint.id}" and its validation commands PASSED a pre-check.`
          : `Builder finished "${checkpoint.id}" (no validation commands defined for a pre-check).`;
      return toolResult(
        `${gateNote} NEXT STEP: call reviewer_run("${checkpoint.id}") — the reviewer runs the validation and judges the result. Do NOT run validation yourself.\n\n${result.digestText}`,
        { checkpointId: checkpoint.id, gate, nextStep: "reviewer_run", digest: result.digestText },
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
      const slot = builderSlot(run);
      run.activeRole = "builder";
      let events;
      try {
        await slot.handle.send(p.text);
        events = await slot.handle.waitForEnd(BUILDER_TIMEOUT_MS);
      } finally {
        run.activeRole = null;
      }
      await refreshWidget(run, ctx);
      const d = digest(events);
      if (takeInterrupted(slot)) {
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
      const info = run ? await slotInfo(builderSlot(run)) : { alive: false };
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
      await builderSlot(run).handle.kill();
      await refreshWidget(run, ctx);
      return toolResult("Builder killed. The next builder_run starts a fresh session.");
    },
  });

  // Lazily create the reviewer slot with its own live wiring: fold events into
  // its activity (feeds the widget/inspect, same as the builder) AND run the
  // edit-cap monitor — accumulate write/edit lines and abort the reviewer when
  // it exceeds REVIEWER_EDIT_CAP_LINES (we can't block its calls from here; the
  // reviewer is a separate process, so we cap by aborting). Reused across
  // reviewer_run calls; the budget resets each checkpoint (see reviewer_run).
  function getOrSpawnReviewer(r: RunContext, ctx: ExtensionContext): AgentSlot {
    const existing = r.agents.get("reviewer");
    if (existing) return existing;

    const handle = createBuilder({
      cwd: ctx.cwd,
      sessionFile: join(ctx.cwd, ".pi", "orchestrator-reviewer-session"),
      // no agent-spawning tools on the reviewer
      extraArgs: [...workerExcludeArgs(), ...thinkingArgs(r.thinking.reviewer)],
      env: workerEnv(), // mark as a worker so it doesn't inherit the bash-guard
    });
    const slot = makeSlot("reviewer", handle);
    r.agents.set("reviewer", slot);

    handle.onEvent((event) => {
      if (disposed) return;
      const now = Date.now();
      slot.activity = foldActivity(slot.activity, event, now);
      // Edit cap: charge write/edit tool starts; abort past budget.
      if (event.kind === "tool_execution_start") {
        const res = chargeEdit(reviewerBudget, event.tool, event.args);
        reviewerBudget = res.budget;
        if (res.overCap && !reviewerCapTripped) {
          reviewerCapTripped = true;
          void handle.interrupt();
          slot.interrupted = true;
          pi.appendEntry("pi-orchestrator-reviewer-cap", {
            usedLines: reviewerBudget.usedLines,
            maxLines: reviewerBudget.maxLines,
            atMs: now,
          });
          ctx.ui.notify(
            `pi-orchestrator: reviewer exceeded its edit budget (${reviewerBudget.usedLines}/${reviewerBudget.maxLines} lines) — aborted. The fix is bigger than "minor"; send it to a builder.`,
          );
        }
      }
      // Live repaint (throttled) so the reviewer panel shows activity too.
      if (now - reviewerLastPaint >= WIDGET_THROTTLE_MS || event.kind === "agent_settled") {
        reviewerLastPaint = now;
        void refreshWidget(r, ctx);
      }
    });

    return slot;
  }

  pi.registerTool({
    name: "reviewer_run",
    label: "Run reviewer",
    description:
      "Hand a completed checkpoint to a FRESH reviewer agent: it runs the checkpoint's validation " +
      "commands itself, judges the result, may make MINOR fixes (bounded by an edit budget), and reports " +
      "pass/fail with findings. Use this instead of running validation yourself. Blocks until the reviewer " +
      "finishes or is aborted (timeout, or edit budget exceeded).",
    parameters: {
      type: "object",
      properties: {
        checkpoint_id: { type: "string", description: "The checkpoint id (already built) to review." },
      },
      required: ["checkpoint_id"],
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!run) throw new Error("no spec is loaded — call spec_load first");
      const p = params as { checkpoint_id: string };
      const checkpoint = run.spec.checkpoints.find((c) => c.id === p.checkpoint_id);
      if (!checkpoint) throw new Error(`unknown checkpoint id "${p.checkpoint_id}"`);

      const slot = getOrSpawnReviewer(run, ctx);
      // Reset the edit budget for this checkpoint's review.
      reviewerBudget = newBudget(REVIEWER_EDIT_CAP_LINES);
      reviewerCapTripped = false;

      const validation = checkpoint.validation.map((v) => `  $ ${v}`).join("\n");
      const task =
        `You are the REVIEWER for checkpoint "${checkpoint.id}".\n\n` +
        `Goal: ${checkpoint.goal}\n\n` +
        `Requirements for this checkpoint:\n${checkpoint.requirements}\n\n` +
        `The full spec is at ${run.specPath} — read its "## Context" section if you need the domain/` +
        `conventions to judge conformance, but don't read more than you need (keep context small).\n\n` +
        `Run these validation commands from the repo root and observe the results:\n${validation}\n\n` +
        `Then judge the built work against the requirements AND the validation:\n` +
        `- If it passes validation and satisfies the requirements, report: PASS.\n` +
        `- If there is a SMALL, obvious fix (a typo, a missing import, a one-line correction), make it ` +
        `with your edit tools and re-run the validation. Keep fixes MINIMAL — you have a limited edit ` +
        `budget (${REVIEWER_EDIT_CAP_LINES} lines); larger changes are the builder's job.\n` +
        `- If validation fails, or the work doesn't meet a requirement and the fix isn't trivial, report: ` +
        `FAIL with specific findings (what failed, expected vs actual, which requirement) for the builder.\n\n` +
        `IMPORTANT: end your reply with a single line that is exactly "PASS" or "FAIL" (one word), followed ` +
        `by your findings. Do not leave the verdict only in your reasoning — state it as reply text.`;

      run.activeRole = "reviewer";
      let result;
      try {
        result = await runAgentTask(run, slot, checkpoint, task, ctx);
      } finally {
        run.activeRole = null;
      }
      await refreshWidget(run, ctx);

      if (reviewerCapTripped) {
        return toolResult(
          `Reviewer for "${checkpoint.id}" was ABORTED — it exceeded its ${REVIEWER_EDIT_CAP_LINES}-line edit budget. ` +
            `The needed change is too large for a "minor" reviewer fix. Send this checkpoint back to a builder ` +
            `(builder_message or builder_kill + builder_run) with the reviewer's findings.\n\n${result.digestText}`,
          { checkpointId: checkpoint.id, reviewerCapExceeded: true, digest: result.digestText },
        );
      }
      if (takeInterrupted(slot)) {
        return toolResult(
          `Reviewer for "${checkpoint.id}" was INTERRUPTED by a human (/inspect). Review the activity and decide how to proceed.\n\n${result.digestText}`,
          { checkpointId: checkpoint.id, interrupted: true, digest: result.digestText },
        );
      }

      // Extract the PASS/FAIL verdict. Small local models often reason entirely
      // in thinking and emit no final text reply, so we scan text AND thinking.
      let v = extractVerdict(result.events);
      // If still no clear verdict, force one with a short follow-up (the model
      // did the work; we just need it to state the outcome plainly).
      if (v.result === null) {
        run.activeRole = "reviewer";
        try {
          await slot.handle.send(
            `You did not end with a clear verdict. Reply with exactly one word — PASS or FAIL — on its own ` +
              `line, then a brief reason. Nothing else.`,
          );
          const followup = await slot.handle.waitForEnd(BUILDER_TIMEOUT_MS);
          v = extractVerdict(followup);
        } finally {
          run.activeRole = null;
        }
        await refreshWidget(run, ctx);
      }

      if (v.result === null) {
        // Even after the follow-up, no verdict. Don't claim one — tell the
        // orchestrator it's inconclusive so it doesn't silently advance.
        return toolResult(
          `Reviewer for "${checkpoint.id}" produced NO CLEAR VERDICT (it did not state PASS or FAIL). Do NOT ` +
            `assume it passed. Either reviewer_run("${checkpoint.id}") again, or send the checkpoint back to a ` +
            `builder. What it did:\n\n${result.digestText}`,
          { checkpointId: checkpoint.id, verdict: null, digest: result.digestText },
        );
      }

      // Record a PASS in the checkpoint's structured outcome so the widget shows
      // it as accepted (✓ validated). Previously a PASS reached the orchestrator
      // as advice text only, leaving the panel stuck on "active"/VALIDATING even
      // after acceptance. A FAIL is NOT terminal here — the checkpoint goes back
      // to the builder for another round — so we leave it "active" (in progress)
      // rather than "failed", which is reserved for a give-up (✗). Preserve the
      // attempt count already recorded for this checkpoint.
      if (v.result === "PASS") {
        const attempts = run.outcomes.get(checkpoint.id)?.attempts ?? 1;
        setOutcome(run, checkpoint.id, "validated", attempts);
        await refreshWidget(run, ctx);
      }

      const findings = (v.text || v.thinking).slice(0, 600);
      const advice =
        v.result === "PASS"
          ? `Verdict: PASS — the checkpoint is accepted. Advance to the next checkpoint.`
          : `Verdict: FAIL — do NOT advance. Send these findings to the builder via builder_message, then reviewer_run again.`;
      return toolResult(
        `Reviewer for "${checkpoint.id}" — ${advice}\n\nReviewer's findings:\n${findings}\n\n${result.digestText}`,
        { checkpointId: checkpoint.id, verdict: v.result, digest: result.digestText },
      );
    },
  });

  // Shared load logic for both the spec_load tool (model-callable) and the
  // /spec-check command (human-callable). Returns a structured result;
  // callers decide how to surface it (tool return value vs. UI notify).
  type LoadResult =
    | { ok: false; error: string }
    | { ok: false; violations: { line: number; message: string }[]; path: string }
    | { ok: true; name: string; checkpoints: Checkpoint[]; thinking: RunContext["thinking"] };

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

    const orchestrator = pi.getThinkingLevel();
    let thinking: RunContext["thinking"];
    try {
      thinking = {
        orchestrator,
        builder: workerThinking("builder", orchestrator),
        reviewer: workerThinking("reviewer", orchestrator),
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
    pi.appendEntry("pi-orchestrator-thinking", thinking);

    const builder = createBuilder({
      cwd: ctx.cwd,
      sessionFile: join(ctx.cwd, ".pi", "orchestrator-builder-session"),
      // no agent-spawning tools on the builder
      extraArgs: [...workerExcludeArgs(), ...thinkingArgs(thinking.builder)],
      env: workerEnv(), // mark as a worker so it doesn't inherit the bash-guard
    });
    const builder0 = makeSlot("builder", builder);
    run = {
      spec: result.spec,
      specPath: path,
      state: { kind: "idle" },
      outcomes: new Map(),
      agents: new Map<AgentRole, AgentSlot>([["builder", builder0]]),
      activeRole: null,
      thinking,
    };

    // Live builder view: fold each streamed event into the builder slot's
    // activity and repaint the widget (throttled) so the TUI shows its recent
    // tool log and streamed text mid-run — not just a post-hoc digest. This is
    // a pure-data push (no async get_state); events flowing implies alive.
    // (When the reviewer slots in, it gets the same onEvent wiring against its
    // own slot — the reviewer's live panel falls out of this pattern.)
    let lastPaintMs = 0;
    const livePaint = () => {
      const r = run;
      if (!r) return;
      // Fast path: no async get_state. paintWidget reads the slots' cached
      // windows + activity to build all panels synchronously.
      paintWidget(ctx, r);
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
      if (disposed) {
        stopTick();
        return;
      }
      livePaint();
      const silentMs = Date.now() - lastEventMs;
      if (!stallWarned && silentMs >= STALL_WARN_MS) {
        stallWarned = true;
        const mins = Math.round(silentMs / 60000);
        const msg = `pi-orchestrator: builder silent ${mins}m — it may be stalled or compacting. Consider builder_status, or builder_kill + builder_run to reset.`;
        try {
          ctx.ui.notify(msg);
        } catch {
          // stale ctx; the audit entry below still records the stall
        }
        pi.appendEntry("pi-orchestrator-builder-stall", { silentMs, atMs: Date.now() });
      }
    };
    const startTick = () => {
      if (tick) return;
      tick = setInterval(onTick, 1000);
      if (typeof tick.unref === "function") tick.unref(); // don't keep the process alive
    };

    builder.onEvent((event) => {
      if (disposed) return;
      const r = run;
      if (!r) return;
      const now = Date.now();
      builder0.activity = foldActivity(builder0.activity, event, now);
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
    return { ok: true, name: result.spec.name, checkpoints: result.spec.checkpoints, thinking };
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
        `Loaded "${res.name}" — ${checkpoints.length} checkpoint(s). Process them IN ORDER. For each checkpoint, ` +
          `the loop is: (1) builder_run(id) to build it, then (2) reviewer_run(id) — the reviewer runs the ` +
          `validation and reports PASS/FAIL. On PASS advance; on FAIL send the findings via builder_message and ` +
          `reviewer_run again. You do NOT run validation yourself — that is the reviewer's job.\n\n${rendered}\n\n` +
          `Thinking: orchestrator ${res.thinking.orchestrator}, builder ${res.thinking.builder}, reviewer ${res.thinking.reviewer}.`,
        { loaded: true, name: res.name, checkpoints, thinking: res.thinking },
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
