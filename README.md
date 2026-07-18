# pi-orchestrator

A 1:1 orchestrator/builder extension for the [pi coding
agent](https://github.com/badlogic/pi-mono), built for spec-driven local-model
workflows: plan with frontier models, implement with a local model, validate
deterministically at every checkpoint.

- **Architecture & rationale**: [PLAN.md](PLAN.md)
- **Spec grammar** (hand to your planning model verbatim): [SPEC_FORMAT.md](SPEC_FORMAT.md)
- **Implementation spec** (this repo, dogfooded): [specs/bootstrap.md](specs/bootstrap.md)

## Usage sketch

```sh
lint-spec specs/my-feature.md   # stage-1 validation, same parser the extension uses
pi-orchestrator-setup           # symlink extension + spec-review skill into ~/.pi/agent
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
