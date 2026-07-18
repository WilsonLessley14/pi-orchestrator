# Spec Format

This document is both the grammar definition and the authoring instructions.
When requesting a spec from a planning model, hand it this file verbatim.

A spec is a single Markdown file. The grammar is strict: `lint-spec <file>`
rejects any deviation with line numbers, and the orchestrator refuses to start
a run on an invalid spec. Strictness lives in the parser, not the file format —
if `lint-spec` passes, the spec is well-formed.

## Grammar

```
spec        = title , [ context ] , checkpoint+
title       = "# Spec: " name           ; first heading in the file
context     = "## Context" , prose      ; optional, shared with every checkpoint
checkpoint  = "## Checkpoint: " id , goal , requirements , validation , [ notes ]
goal        = "Goal: " sentence         ; first non-blank line after the heading
requirements= "### Requirements" , prose ; non-empty
validation  = "### Validation" , fenced block tagged `validation`
notes       = "### Notes" , prose       ; optional
```

Rules enforced by the parser:

1. The first heading must be `# Spec: <name>`. `<name>` is a kebab-case slug.
2. `## Context` may appear at most once, before the first checkpoint.
3. At least one `## Checkpoint: <id>` section. Ids are kebab-case and unique.
   Prefix with an ordinal (`1-`, `2-`, …) — execution order is document order.
4. The first non-blank line after a checkpoint heading is `Goal: <one sentence>`.
5. Every checkpoint has a non-empty `### Requirements` section.
6. Every checkpoint has a `### Validation` section containing exactly one
   fenced code block tagged `validation`: one shell command per line, run from
   the repo root, each must exit 0. Blank lines and `#` comments are allowed.
   At least one command per checkpoint.
7. `### Notes` is optional freeform prose (hints, file lists, caveats).
8. No headings other than the ones above. No H2 except `Context`/`Checkpoint`,
   no H3 except `Requirements`/`Validation`/`Notes`.

## Authoring guidance (for the planning model)

- One checkpoint = one commit-sized tranche of work a small local model can
  complete in a single focused session. Prefer more, smaller checkpoints.
- Requirements are instructions to an implementation agent that has NOT seen
  this conversation: name exact file paths, function names, and behaviors.
  Do not reference "as discussed" or prior context.
- Validation commands are the acceptance test. They must be runnable
  non-interactively and deterministic. If a checkpoint's success cannot be
  expressed as commands, the checkpoint is too vague — split or sharpen it.
- Put anything the builder needs across all checkpoints (conventions,
  constraints, style) in `## Context`, not repeated per checkpoint.

## The domain reference (convention, not grammar)

A project's boundary — its purpose, contracts, and testing commitments —
lives in a living `DOMAIN.md` at the project root (see `DOMAIN_FORMAT.md`),
not in the spec. The spec *references* it and lists any changes the work
implies, so the implementation agent gets the boundary for free without the
spec restating it.

By convention, `## Context` opens with two lines:

```
Domain: ./DOMAIN.md
Proposed domain changes:
- <each delta to DOMAIN.md this work implies, or "none">
```

The parser does not enforce these (Context is free prose), but the
`/start-session spec` workflow always writes them, and lint-passing specs
authored that way will have them. If the project has no `DOMAIN.md` yet,
establish it first — a spec against an undefined boundary is just a task list.

## Example

```markdown
# Spec: add-retry-to-fetcher

## Context
Domain: ./DOMAIN.md
Proposed domain changes:
- Surfaces new contract: decide(attempt, errorKind) in src/core/retry.ts

TypeScript, functional core / imperative shell. No new dependencies.

## Checkpoint: 1-retry-core
Goal: Pure retry/backoff decision function.

### Requirements
- Create src/core/retry.ts exporting decide(attempt, errorKind) returning
  { kind: "retry", delayMs } | { kind: "give-up" }.
- Exponential backoff with jitter, max 5 attempts.

### Validation
```validation
node --test test/retry.test.ts
```
```
