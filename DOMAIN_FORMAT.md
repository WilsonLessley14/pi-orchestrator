# Domain Format

`DOMAIN.md` is a **living document at the project root**. It describes what a
project *is* and what it *promises* — the boundary within which all work
happens. Unlike a spec (which describes one tranche of change and is then
done), the domain document persists and evolves across many specs. It is the
single source of truth an implementation agent reads to understand the
project it is changing.

A spec references `DOMAIN.md` and proposes changes to it; it does not restate
it. When a project is greenfield, authoring the initial `DOMAIN.md` is the
first thing that happens — before any spec.

This document is both the format definition and the authoring instructions.
Hand it to a planning model when establishing or updating a domain.

## Structure

`DOMAIN.md` is Markdown with these sections. Keep it tight — this is a map,
not a manual. If a section would restate what the code already says plainly,
shorten it.

```markdown
# Domain: <project-name>

## Purpose
<Why this project exists, in a few sentences. What problem it owns, and —
just as important — what it deliberately does NOT own. A reader should be
able to tell, from this alone, whether a proposed change belongs here.>

## Contracts
The interfaces this project holds at its boundaries. Three kinds:

### Surfaced
<What this project exposes to its consumers: public APIs, CLI commands,
file formats, exported types, wire protocols. These are promises OTHERS
depend on — changing them is a breaking change.>

### Respected
<Invariants and conventions the project holds internally: architectural
rules (e.g. "functional core / imperative shell"), data invariants, ordering
guarantees. These are promises the project makes to ITSELF; violating them
is a bug even if nothing external breaks.>

### Required
<What this project depends on from the outside: external services, upstream
APIs, environment assumptions, other systems' contracts it consumes. If one
of these changes underneath, this project breaks.>

## Testing Commitments
<What the project promises to keep tested, and how. Not a list of every
test — the *commitments*: which behaviors must always have coverage, what
"validated" means here (the commands, the bar), and any explicitly
untested-by-choice areas with the reason. A checkpoint's `### Validation`
commands should be consistent with what this section promises.>
```

## Rules

1. `# Domain: <name>` is the first heading; `<name>` matches the project.
2. All four top-level sections (`Purpose`, `Contracts`, `Testing
   Commitments`) are present. `Contracts` has all three subsections; a
   subsection that genuinely doesn't apply says so explicitly ("Surfaced:
   none — internal library") rather than being omitted.
3. Contracts name concrete things (paths, function names, protocols), not
   vague categories. "Surfaces `parseSpec(text)` in src/core/spec.ts"
   beats "surfaces a parser."
4. This is the boundary an implementation agent works within. Anything the
   agent must not break belongs in Contracts; anything it must keep tested
   belongs in Testing Commitments.

## Relationship to specs

A spec's `## Context` block references this document and lists any proposed
changes to it (see SPEC_FORMAT.md):

```markdown
## Context
Domain: ./DOMAIN.md
Proposed domain changes:
- Surfaces new contract: <...>   (or "none")
```

When a spec is implemented and it proposed domain changes, `DOMAIN.md` is
updated to match — the domain and the code stay in lockstep. The domain doc
is never left describing a contract the code no longer honors.
