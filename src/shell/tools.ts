// Imperative shell. Registers the four builder tools + /spec-check, and keeps
// the TUI widget in sync by calling ctx.ui.setWidget(renderWidget(...)) on
// every state transition. Checkpoint outcomes are persisted with
// pi.appendEntry (the audit trail — no other logging).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "../pi-types.ts";
import { parseSpec, type Spec, type Checkpoint } from "../core/spec.ts";
import { transition, type RunState } from "../core/state.ts";
import { decide, type FailureKind } from "../core/policy.ts";
import { digest } from "../core/digest.ts";
import { renderWidget, type CheckpointOutcome, type BuilderInfo } from "../core/render.ts";
import { createBuilder, ProcessExitedError, TimeoutError, type BuilderHandle } from "./builder.ts";
import type { BuilderEvent } from "../core/rpc.ts";

const BUILDER_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes per tranche

interface RunContext {
  spec: Spec;
  state: RunState;
  outcomes: Map<string, CheckpointOutcome>;
  builder: BuilderHandle;
}

export function registerAll(pi: ExtensionAPI): void {
  let run: RunContext | null = null;

  function outcomesArray(r: RunContext): CheckpointOutcome[] {
    return r.spec.checkpoints.map(
      (c) => r.outcomes.get(c.id) ?? { id: c.id, status: "pending" as const, attempts: 0 },
    );
  }

  async function refreshWidget(r: RunContext, ctx: ExtensionContext): Promise<void> {
    const info: BuilderInfo = await builderInfo(r.builder);
    ctx.ui.setWidget(renderWidget(r.state, r.spec.checkpoints, outcomesArray(r), info, Date.now()));
  }

  async function builderInfo(builder: BuilderHandle): Promise<BuilderInfo> {
    const s = await builder.status();
    if (!s.alive) return { alive: false };
    const data = s.state as { turn?: number; contextPct?: number } | undefined;
    return { alive: true, turn: data?.turn, contextPct: data?.contextPct };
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
      if (!run) throw new Error("no spec is loaded — run /spec-check first, then start a run");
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
      return { digest: result.digestText };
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
      return { digest: digest(events) };
    },
  });

  pi.registerTool({
    name: "builder_status",
    label: "Builder status",
    description: "Report whether the builder is alive, its current turn, and context usage.",
    parameters: { type: "object", properties: {} },
    async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
      if (!run) return { alive: false };
      return builderInfo(run.builder);
    },
  });

  pi.registerTool({
    name: "builder_kill",
    label: "Kill builder",
    description: "Hard-reset the builder. The next builder_run starts a fresh session.",
    parameters: { type: "object", properties: {} },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      if (!run) return { ok: true };
      await run.builder.kill();
      await refreshWidget(run, ctx);
      return { ok: true };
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

      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch (err) {
        ctx.ui.notify(`cannot read ${path}: ${(err as Error).message}`);
        return;
      }

      const result = parseSpec(text);
      if (!result.ok) {
        ctx.ui.notify(
          `${path}: ${result.violations.length} violation(s):\n` +
            result.violations.map((v) => `  ${path}:${v.line}: ${v.message}`).join("\n"),
        );
        return;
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
      };

      ctx.ui.notify(`loaded ${result.spec.name} — ${result.spec.checkpoints.length} checkpoint(s)`);
      await refreshWidget(run, ctx);
    },
  });
}
