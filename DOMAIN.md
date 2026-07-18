# Domain: pi-orchestrator

## Purpose
pi-orchestrator supervises a local implementation model so that specs planned
with frontier models can be handed to a local model (via the pi coding agent)
and executed reliably. It owns the *orchestration* boundary: reading a spec,
running a builder agent per checkpoint, and validating the result.

It does **not** own: the model server (that's llama-server), the agent runtime
(that's pi/pi-mono), or the authoring of the work itself (that's the human +
frontier model, aided by the `start-session` skill). It is glue with judgment,
not an agent framework and not an inference stack.

## Contracts

### Surfaced
- `lint-spec <file>` CLI — exit 0 valid, 1 violations (`path:line: message`),
  2 usage/read error.
- The pi extension's tools (model-callable): `spec_load`, `builder_run`,
  `builder_message`, `builder_status`, `builder_kill`; plus the `/spec-check`
  slash command (human-callable).
- The spec grammar (`SPEC_FORMAT.md`) and domain format (`DOMAIN_FORMAT.md`) —
  file formats other tools and planning models depend on.
- Flake outputs: `packages.{lint-spec, pi-orchestrator-setup}` and the
  nixos/darwin modules consumed by myNixOs.

### Respected
- Functional core / imperative shell: every decision is a pure function in
  `src/core/` (unit-tested, no I/O); `src/shell/` and `src/cli/` only perform
  I/O and contain no decision logic.
- Zero runtime dependencies — node builtins only. Import specifiers include
  the `.ts` extension; erasable TypeScript syntax only.
- `src/core/spec.ts` is the single parser shared by every consumer
  (`lint-spec` CLI, `/spec-check` command, `spec_load` tool) — no duplicate
  grammar.
- One builder, singleton (not a pool). No persistence beyond pi's own session
  files. No metrics/logging backend. (See PLAN.md non-goals.)

### Required
- The pi coding agent (`badlogic/pi-mono`): its extension API and its
  `pi --mode rpc` JSONL protocol. If either changes shape, the shell breaks.
- A local OpenAI-compatible model endpoint (llama-server) — consumed by pi,
  not directly by this project, but assumed present for real runs.
- Node ≥ 22.18 for native TypeScript type stripping.

## Testing Commitments
- Everything in `src/core/` stays covered by `node:test` tests
  (`test/*.test.ts`); the pure core is the correctness-critical surface.
- The spec parser is tested against both valid specs (including this repo's
  own `specs/bootstrap.md`) and fixtures for each violation class.
- The builder shell is tested against a scripted fake-pi child
  (`test/fixtures/fake-pi.ts`) covering happy/hang/crash paths — no real model
  required.
- "Validated" for a change means the affected `node --test` files pass and
  `tsc --noEmit` is clean (dev shell).
- Explicitly untested by choice: live end-to-end TUI behavior (widget
  rendering in a real pi session, a real model-backed builder run) — verified
  manually, since it needs a running pi + llama-server.
