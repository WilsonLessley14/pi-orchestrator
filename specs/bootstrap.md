# Spec: pi-orchestrator-bootstrap

## Context
This repo implements the architecture in PLAN.md — read it before starting.
Functional core / imperative shell: pure decision functions in src/core/ with
node:test coverage, thin I/O wiring in src/shell/ and src/cli/. Zero runtime
dependencies (node builtins only). Import specifiers must include the `.ts`
extension; erasable TypeScript syntax only (no enums, no namespaces). Type
stubs for the pi extension API live in src/pi-types.ts. All stub files exist
with their intended exports documented — fill them in, keeping signatures
unless there is a reason to change them.

## Checkpoint: 1-spec-parser
Goal: Implement the strict spec grammar parser in src/core/spec.ts.

### Requirements
- Implement parseSpec(text) per the grammar and eight rules in SPEC_FORMAT.md,
  returning ParseResult as declared in the stub.
- Violations carry 1-indexed line numbers and human-readable messages; report
  all violations found, not just the first.
- Write test/spec.test.ts using node:test: specs/bootstrap.md itself must
  parse ok; test/fixtures/invalid-missing-validation.md must fail with a
  violation naming the offending checkpoint; add cases for duplicate ids,
  missing Goal line, unknown headings, and empty Requirements.

### Validation
```validation
node --test test/spec.test.ts
```

## Checkpoint: 2-lint-cli
Goal: Working lint-spec CLI distributed as a flake package.

### Requirements
- src/cli/lint-spec.ts is already implemented as a thin shell; adjust only if
  the ParseResult shape changed in checkpoint 1.
- `nix build .#lint-spec` must produce a runnable bin.
- Exit codes: 0 valid, 1 violations (printed as `path:line: message`),
  2 usage/read errors.

### Validation
```validation
nix build .#lint-spec
./result/bin/lint-spec specs/bootstrap.md
```

## Checkpoint: 3-rpc-codec
Goal: JSONL codec for pi RPC-mode traffic in src/core/rpc.ts.

### Requirements
- parseEventLine(line): parse one stdout line into a typed BuilderEvent
  (agent_start, agent_end, tool_execution_start, tool_execution_end,
  message_update, extension_error, response) or null for unrecognized lines —
  never throw on malformed input.
- encodeCommand(cmd): serialize prompt / steer / abort / get_state commands to
  a single JSON line with an id field for response correlation.
- Split strictly on \n, tolerate trailing \r (per pi rpc docs).
- Tests in test/rpc.test.ts against hand-written JSONL fixture lines.

### Validation
```validation
node --test test/rpc.test.ts
```

## Checkpoint: 4-state-and-policy
Goal: Pure run state machine and failure policy.

### Requirements
- src/core/state.ts: transition(state, event) over the states Idle,
  BuilderRunning, Validating, Remediating, Done, Failed as declared in the
  stub. Illegal transitions return the unchanged state (never throw).
- State tracks current checkpoint id and attempt count.
- src/core/policy.ts: decide(failureKind, attempt) per PLAN.md — first
  tool_error/process_exit gets Nudge, repeated failures Respawn then
  Escalate, validation_failed goes to Remediating via Escalate to the
  orchestrator model, cap attempts at 3 then GiveUp.
- Tests in test/state.test.ts covering the happy path end-to-end and every
  failure branch of the policy.

### Validation
```validation
node --test test/state.test.ts
```

## Checkpoint: 5-digest
Goal: Compress a builder event stream into a compact summary.

### Requirements
- src/core/digest.ts: digest(events) returns a short plain-text summary of a
  BuilderEvent[] — tools invoked with success/failure counts, files touched
  when derivable from tool names/args, the builder's final assistant message
  (truncated to a budget parameter, default 500 chars), and any errors.
- Deterministic: same events in, same string out. No I/O.
- Tests in test/digest.test.ts using a recorded-style fixture array.

### Validation
```validation
node --test test/digest.test.ts
```

## Checkpoint: 6-builder-shell
Goal: Child-process management for the pi RPC builder.

### Requirements
- src/shell/builder.ts: spawn `pi --mode rpc` via node:child_process with a
  session file under the project's .pi directory; expose start(task),
  send(text), status(), kill(), and a blocking waitForEnd(timeoutMs) that
  resolves on agent_end, rejects on timeout/process exit.
- All line framing goes through core/rpc.ts; all reactions to failures go
  through core/policy.ts. No decision logic in this file.
- Respawn support: relaunch with the same --session file to resume.
- Test with a fake child: test/fixtures/fake-pi.ts, a script that speaks the
  JSONL protocol over stdin/stdout with scripted responses (happy path, hang,
  crash). test/builder.test.ts drives builder.ts against it.

### Validation
```validation
node --test test/builder.test.ts
```

## Checkpoint: 7-extension-wiring
Goal: Wire tools, /spec-check, and the state widget into the pi extension entry.

### Requirements
- src/core/render.ts: renderWidget(state, checkpoints, builderInfo) returning
  string[] matching the mock in PLAN.md (✓ ▶ · ✗ markers, active state +
  elapsed, builder liveness footer).
- src/shell/tools.ts: register builder_run, builder_message, builder_status,
  builder_kill (Typebox param schemas via pi), register /spec-check command
  (parse a spec path, print plan or violations), call ctx.ui.setWidget with
  render output on every state transition, append checkpoint outcomes with
  pi.appendEntry.
- src/index.ts: default export wiring it together; on startup of a run,
  parse the spec with core/spec.ts and refuse invalid specs.
- Tests in test/render.test.ts for the widget rendering.

### Validation
```validation
node --test test/render.test.ts
node --test test/spec.test.ts test/rpc.test.ts test/state.test.ts test/digest.test.ts test/builder.test.ts
```

### Notes
End-to-end TUI behavior (widget display, live builder run) is validated
manually: `pi-orchestrator-setup`, open pi, run /spec-check against
specs/bootstrap.md, then a real builder_run against a toy spec.
