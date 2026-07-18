# pi-orchestrator — Architecture Plan

Design record for the greenfield. The implementation work itself is specified
in [specs/bootstrap.md](specs/bootstrap.md) (written in this repo's own spec
format — dogfooding starts at checkpoint zero).

## Purpose & constraints

Workflow: specs are planned with frontier models, implemented by local models
running under the [pi coding agent](https://github.com/badlogic/pi-mono).
Local inference is llama-server on an M1 Mac (64 GB unified memory) serving a
single ~31B 8-bit model, so compute is the binding constraint.

The orchestrator/builder split exists to fix the observed failure modes of
handing a spec directly to a local model:

- a failed tool call killing the loop halfway through
- no checkpointing
- no testing / validation of claimed work

The human drives the orchestrator interactively (pi TUI). Local models are a
handshake between engineer and agent — managed, not hands-off.

## Core decision: extension + RPC child

**The orchestrator is a pi extension. The builder is an unmodified
`pi --mode rpc` child process.** All custom code lives in one extension; the
builder needs nothing. pi's RPC mode speaks strict JSONL over stdin/stdout
(`prompt` / `steer` / `abort` / `get_state` in; `agent_start`,
`tool_execution_*`, `agent_end`, `extension_error` events out), and builder
sessions persist to files — so crash recovery is "respawn pointing at the same
session file".

Topology is 1:1 (one orchestrator, one builder) — a singleton, not a pool.

## Orchestrator tools (exactly four)

| Tool | Behavior |
|---|---|
| `builder_run(task, context_files?)` | Spawn child if needed, send tranche as `prompt`, **block** until `agent_end` or timeout; return digested summary + final message |
| `builder_message(text)` | Follow-up into the same builder session (remediation, keeps builder context) |
| `builder_status()` | Liveness, mid-turn?, token usage (from `get_state`) |
| `builder_kill()` | Hard reset; next `builder_run` starts fresh |

Blocking call-and-response, not async polling: a small local model handles a
synchronous loop far more reliably, and while the tool blocks the orchestrator
is not generating, so the two agents never contend for GPU generation — only
KV-cache memory.

## Failure handling (shell watches, core decides)

The shell observes `extension_error`, abnormal `agent_end`, process exit, and
timeouts. A pure policy function `(failureKind, attempt) → Nudge | Respawn |
Escalate | GiveUp` decides the response:

- **Nudge**: re-`prompt`/`steer` the builder (one automatic nudge before the
  orchestrator model is even told)
- **Respawn**: relaunch `pi --mode rpc --session <same file>` to resume
- **Escalate**: surface to the orchestrator model / the human

## Three-stage spec validation

The grammar is defined in [SPEC_FORMAT.md](SPEC_FORMAT.md). One parser
(`src/core/spec.ts`) serves all three stages — same code files, no duplication:

1. **`lint-spec <file>`** — CLI, a thin imperative shell around
   `core/spec.ts`, distributed as a flake package (`nix run`, or on PATH via
   the dendritic module). Run it after a frontier model hands over a spec.
2. **`spec-review` skill** — agent skill
   (skills/pi-agent/spec-review/SKILL.md) that runs lint-spec and minimally
   repairs *formatting* violations without touching requirement content. For
   the "spec is 95% fine but hallucinated formatting breaks the parse" case.
3. **Orchestrator startup** — parses the spec before any run begins; refuses
   invalid specs. Free, since it uses the same parser.

Deterministic-first validation of *work*: each checkpoint's `validation`
commands are executed by the orchestrator's built-in bash tool and checked by
exit code. Model judgment only adjudicates fuzzy outcomes.

## Functional core / imperative shell

Every *decision* is a pure core function; the shell only executes I/O. The
shell contains no `if` about *what* to do — only *how* to spawn/read/write.
Core is unit-tested against recorded JSONL fixtures; no model in the loop.

```
src/
├── core/            # pure, no I/O, node:test coverage
│   ├── spec.ts      # strict spec grammar → Checkpoint[] | Violation[] (single source of truth)
│   ├── rpc.ts       # JSONL codec: line → typed BuilderEvent, Command → line
│   ├── state.ts     # run state machine: Idle → BuilderRunning → Validating → Remediating → Done/Failed
│   ├── digest.ts    # builder event stream → compact summary (context-budget workhorse)
│   ├── policy.ts    # (failureKind, attempt) → Nudge | Respawn | Escalate | GiveUp
│   └── render.ts    # (RunState, Checkpoint[], BuilderInfo) → widget lines
├── shell/
│   ├── builder.ts   # child_process spawn/kill, JSONL framing, timeouts
│   └── tools.ts     # pi.registerTool ×4, /spec-check command, setWidget on transitions
├── cli/
│   └── lint-spec.ts # stage-1 validation CLI (thin shell around core/spec.ts)
├── pi-types.ts      # minimal structural types for the pi extension API
└── index.ts         # extension entry: export default (pi) => …
```

### TUI widget

`ctx.ui.setWidget()` holds a persistent block, re-rendered on every state
transition from `core/render.ts` — derived from the state machine, never
separately maintained:

```
┌─ orchestrator ──────────────────────────────┐
│ ✓ 1-retry-core       validated (2 attempts) │
│ ▶ 2-wire-fetcher     BUILDER_RUNNING  3m12s │
│ · 3-integration                             │
│                                             │
│ builder: alive · turn 4 · ctx 41%           │
└─────────────────────────────────────────────┘
```

`✓` validated / `▶` active / `·` pending / `✗` failed; footer shows builder
liveness + context usage — the instrument telling the human when to step in.

## Runtime & packaging conventions

- **Zero runtime dependencies.** Node builtins only (`child_process`,
  `readline`, `fs`). The extension loads via jiti (pi does this natively);
  the CLI runs under node ≥22.18 native type stripping. Consequences:
  - import specifiers must include the `.ts` extension
  - erasable TypeScript syntax only (no enums, no namespaces) —
    `erasableSyntaxOnly` is set in tsconfig
- **src/ is the artifact.** The flake packages are a shellApplication wrapping
  `node src/cli/lint-spec.ts` and a setup script symlinking `src/` into
  `~/.pi/agent/extensions/pi-orchestrator` (mirrors the `llamactl
  setup-harness` pattern in myNixOs). No buildNpmPackage, no node_modules in
  any closure.
- **Dev-only tooling**: `npm i -D typescript @types/node` inside the dev shell
  for `tsc --noEmit`; node_modules is gitignored and never shipped.
- **Flake outputs**: `packages.{lint-spec, pi-orchestrator-setup, default}`,
  `devShells.default`, and dendritic modules `flake.nixosModules.pi-orchestrator`
  / `flake.modules.darwin.pi-orchestrator` (same shape myNixOs already
  consumes for agent-harness).

## Context budget (integration note — change lives in myNixOs, not here)

One `llama-server`, one model load, `--parallel 2`, `kv_unified` left at its
default — so each of the 2 slots gets the *full* `--ctx-size`, not a split.
`ctxSize` is directly the per-agent budget (total KV memory is `ctxSize × 2`).

Two separate server processes (one per agent, for hard slot isolation) was
considered and rejected: the model is ~30GB, two loads won't fit in 64GB.

pi's OpenAI-compatible endpoint can't pin a request to a slot (llama.cpp's
`id_slot` only exists on its native `/completion` endpoint). Relies instead
on llama.cpp's `--slot-prompt-similarity` (default `0.10`) to keep each
agent's growing conversation sticky to its own slot — a soft guarantee, not
hard. Worst case (both slots idle, ambiguous match) is a reprocessed prompt,
not corrupted context. Acceptable trade for one model load.

`models.json` stays single-provider; `contextWindow` = `ctxSize` directly.

See `agentHarness.contextSplit` in myNixOs (`modules/features/agent-harness.nix`)
— `enable = false` by default, verified to leave existing config unchanged.

The real fix is upstream: pi-agent-harness (the RPC child interface) could
expose `id_slot` pinning through to a single shared llama-server, turning
the soft prompt-similarity guarantee into a hard one without any extra
model loads or processes — see `~/notes/pi-agent-harness-multi-slot.md`.

## Non-goals

Written down so this never grows a Grafana:

- one builder, singleton — no pool, no parallelism
- no persistence beyond pi's own session files (`pi.appendEntry` drops
  checkpoint outcomes into the orchestrator session — that's the audit trail)
- no metrics/logging backend, no dashboards
- no web anything
- no headless orchestrator for now (architecturally free later: run the
  orchestrator itself under `--mode rpc`)

## Open items (verify during implementation)

- Exact npm package name for pi's extension API types — replace
  `src/pi-types.ts` with `import type` from the real package in the dev shell
  once pinned. Runtime is unaffected (type-only imports are erased).
- Confirm pi discovers extensions through a *symlinked* directory in
  `~/.pi/agent/extensions/` and skills in `~/.pi/agent/skills/` (llamactl's
  models.json symlink suggests symlinks are fine).
- Skills are split by harness: `skills/pi-agent/*` (local-model skills like
  spec-review) link into `~/.pi/agent/skills/`; `skills/claude/*` (frontier
  authoring skills like start-session) link into `~/.claude/skills/`.
  `pi-orchestrator-setup` links both and clears its own prior links so a
  skill moving between harnesses doesn't orphan.
- Exact shape of RPC `get_state` output for the widget footer (ctx %, turn).
