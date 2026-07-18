# pi-orchestrator

A 1:1 orchestrator/builder extension for the [pi coding
agent](https://github.com/badlogic/pi-mono), built for spec-driven local-model
workflows: plan with frontier models, implement with a local model, validate
deterministically at every checkpoint.

- **Architecture & rationale**: [PLAN.md](PLAN.md)
- **Spec grammar** (hand to your planning model verbatim): [SPEC_FORMAT.md](SPEC_FORMAT.md)
- **Domain format** (the living project-boundary doc): [DOMAIN_FORMAT.md](DOMAIN_FORMAT.md)
- **This project's own domain** (dogfooded): [DOMAIN.md](DOMAIN.md)
- **Implementation spec** (this repo, dogfooded): [specs/bootstrap.md](specs/bootstrap.md)

## Authoring a spec

Specs draw the boundary for work an implementation agent completes. The
`start-session` skill drafts one for you, domain-first:

```
/start-session spec
```

It reads `DOMAIN.md` (the project's living purpose/contracts/testing
boundary), drafts a full spec that references the domain and proposes any
changes to it, then refines section by section and lint-checks the result.
Greenfield projects establish `DOMAIN.md` first.

## Implementing a spec

In a pi session (local model), the `implement` skill puts you in the
orchestrator role:

```
/implement specs/my-feature.md
```

It loads the spec (`/spec-check`), then runs each checkpoint through the
builder agent (`builder_run`), validates the result by running that
checkpoint's own `### Validation` commands, and only advances when they pass —
remediating via `builder_message` when they don't. The orchestrator never
implements; it supervises and validates.

## Usage sketch

```sh
lint-spec specs/my-feature.md   # stage-1 validation, same parser the extension uses
pi-orchestrator-setup           # symlink extension + pi/claude skills into their harness dirs
pi                              # drive the orchestrator interactively; /spec-check, builder_* tools
```

## Flake outputs

- `packages.{lint-spec, pi-orchestrator-setup}`
- `nixosModules.pi-orchestrator` / `modules.darwin.pi-orchestrator` —
  dendritic modules that put both bins on PATH

## Non-goals

One builder (no pool), no persistence beyond pi session files, no
metrics/logging backend, no web anything. See PLAN.md for the full list —
these are load-bearing.
