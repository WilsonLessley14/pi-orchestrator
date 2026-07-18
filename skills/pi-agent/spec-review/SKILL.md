---
name: spec-review
description: Review and minimally repair a spec file that fails lint-spec, fixing formatting violations without altering requirement content. Use when a spec written by a planning model does not parse.
---

# Spec Review

You are repairing a spec file so it conforms to the strict grammar in
SPEC_FORMAT.md (in the pi-orchestrator repo, or alongside the spec). The spec
content — goals, requirements, validation commands — was authored deliberately
and is not yours to change.

## Procedure

1. Run `lint-spec <file>` and read every reported violation (`path:line:
   message`).
2. For each violation, apply the *minimal* formatting fix: correct a
   malformed heading, add a missing `Goal:` prefix, fence an unfenced
   validation block and tag it `validation`, fix a non-kebab-case id, move a
   stray section under its checkpoint.
3. Never add, remove, or reword requirements, goals, or validation commands.
   If a violation cannot be fixed without inventing content (e.g. a checkpoint
   has no Validation section at all), do not invent it — report it back as a
   content gap the planning model must fill.
4. Re-run `lint-spec` after each round of fixes. Repeat until it exits 0 or
   only content gaps remain.
5. Report: violations fixed (with what changed), and any content gaps that
   need the planning model.

## Constraints

- Formatting only. A 95%-correct spec with hallucinated formatting should
  come out 100% parseable with identical meaning.
- If more than roughly a third of the file needs restructuring, stop and
  report — the spec should be regenerated, not repaired.
