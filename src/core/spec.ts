// Pure. Strict spec-grammar parser — the single source of truth used by the
// lint-spec CLI (stage 1), the /spec-check command, and orchestrator startup
// (stage 3). Grammar and rules: SPEC_FORMAT.md.

export interface Checkpoint {
  id: string;
  goal: string;
  requirements: string;
  /** Shell commands, one per line of the `validation` fence; each must exit 0. */
  validation: string[];
  notes?: string;
}

export interface Spec {
  name: string;
  context?: string;
  checkpoints: Checkpoint[];
}

export interface Violation {
  /** 1-indexed line number in the source file. */
  line: number;
  message: string;
}

export type ParseResult =
  | { ok: true; spec: Spec }
  | { ok: false; violations: Violation[] };

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const TITLE_RE = /^# Spec: (.*)$/;
const CONTEXT_RE = /^## Context\s*$/;
const CHECKPOINT_RE = /^## Checkpoint: (.*)$/;
const REQUIREMENTS_RE = /^### Requirements\s*$/;
const VALIDATION_RE = /^### Validation\s*$/;
const NOTES_RE = /^### Notes\s*$/;
const GOAL_RE = /^Goal: (.*)$/;
const H1_RE = /^# /;
const H2_RE = /^## /;
const H3_RE = /^### /;
const FENCE_OPEN_RE = /^```(\S*)\s*$/;
const FENCE_CLOSE_RE = /^```\s*$/;

interface Block {
  /** One of: title, context, checkpoint, requirements, validation, notes */
  kind: "title" | "context" | "checkpoint" | "requirements" | "validation" | "notes";
  headingLine: number;
  /** For checkpoint blocks, the raw id text from the heading. */
  id?: string;
  /** Body lines (excluding the heading), each paired with its source line number. */
  body: Array<{ line: number; text: string }>;
}

export function parseSpec(text: string): ParseResult {
  const lines = text.split("\n");
  const violations: Violation[] = [];

  // --- Pass 1: split into top-level blocks by heading lines. --------------
  const blocks: Block[] = [];
  let current: Block | null = null;
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i];

    // Track fenced code blocks so headings/markers inside them are inert.
    if (inFence) {
      if (FENCE_CLOSE_RE.test(raw)) inFence = false;
      current?.body.push({ line: lineNo, text: raw });
      continue;
    }
    if (FENCE_OPEN_RE.test(raw)) {
      inFence = true;
      current?.body.push({ line: lineNo, text: raw });
      continue;
    }

    let m: RegExpMatchArray | null;
    if ((m = raw.match(TITLE_RE))) {
      current = { kind: "title", headingLine: lineNo, body: [{ line: lineNo, text: m[1] }] };
      blocks.push(current);
    } else if (CONTEXT_RE.test(raw)) {
      current = { kind: "context", headingLine: lineNo, body: [] };
      blocks.push(current);
    } else if ((m = raw.match(CHECKPOINT_RE))) {
      current = { kind: "checkpoint", headingLine: lineNo, id: m[1].trim(), body: [] };
      blocks.push(current);
    } else if (REQUIREMENTS_RE.test(raw)) {
      current = { kind: "requirements", headingLine: lineNo, body: [] };
      blocks.push(current);
    } else if (VALIDATION_RE.test(raw)) {
      current = { kind: "validation", headingLine: lineNo, body: [] };
      blocks.push(current);
    } else if (NOTES_RE.test(raw)) {
      current = { kind: "notes", headingLine: lineNo, body: [] };
      blocks.push(current);
    } else if (H1_RE.test(raw)) {
      violations.push({ line: lineNo, message: `unexpected top-level heading: "${raw}"` });
      current = null;
    } else if (H2_RE.test(raw)) {
      violations.push({
        line: lineNo,
        message: `unexpected heading: "${raw}" (only "## Context" and "## Checkpoint: <id>" are allowed)`,
      });
      current = null;
    } else if (H3_RE.test(raw)) {
      violations.push({
        line: lineNo,
        message: `unexpected heading: "${raw}" (only "### Requirements", "### Validation", "### Notes" are allowed)`,
      });
      current = null;
    } else {
      current?.body.push({ line: lineNo, text: raw });
    }
  }

  if (inFence) {
    violations.push({ line: lines.length, message: "unterminated fenced code block" });
  }

  // --- Pass 2: assemble blocks into a Spec, validating structure. ---------
  if (blocks.length === 0 || blocks[0].kind !== "title") {
    violations.push({
      line: 1,
      message: 'file must start with "# Spec: <name>"',
    });
    return { ok: false, violations };
  }

  const titleBlock = blocks[0];
  const name = titleBlock.body[0]?.text.trim() ?? "";
  if (!KEBAB.test(name)) {
    violations.push({
      line: titleBlock.headingLine,
      message: `spec name "${name}" must be kebab-case`,
    });
  }

  let context: string | undefined;
  let contextSeen = false;
  let checkpointStarted = false;
  const checkpoints: Checkpoint[] = [];
  const seenIds = new Set<string>();

  let i = 1;
  while (i < blocks.length) {
    const block = blocks[i];

    if (block.kind === "title") {
      violations.push({ line: block.headingLine, message: '"# Spec:" may only appear once, as the first line' });
      i++;
      continue;
    }

    if (block.kind === "context") {
      if (checkpointStarted) {
        violations.push({ line: block.headingLine, message: '"## Context" must appear before the first checkpoint' });
      } else if (contextSeen) {
        violations.push({ line: block.headingLine, message: '"## Context" may only appear once' });
      } else {
        contextSeen = true;
        context = joinBody(block.body);
      }
      i++;
      continue;
    }

    if (block.kind === "checkpoint") {
      checkpointStarted = true;
      const result = parseCheckpoint(block, blocks, i, violations);
      i = result.next;
      if (result.checkpoint) {
        const id = result.checkpoint.id;
        if (!KEBAB.test(id)) {
          violations.push({ line: block.headingLine, message: `checkpoint id "${id}" must be kebab-case` });
        } else if (seenIds.has(id)) {
          violations.push({ line: block.headingLine, message: `duplicate checkpoint id "${id}"` });
        } else {
          seenIds.add(id);
        }
        checkpoints.push(result.checkpoint);
      }
      continue;
    }

    // requirements / validation / notes appearing outside a checkpoint
    violations.push({
      line: block.headingLine,
      message: `"${headingText(block)}" must appear inside a "## Checkpoint:" section`,
    });
    i++;
  }

  if (checkpoints.length === 0 && !checkpointStarted) {
    violations.push({ line: titleBlock.headingLine, message: "spec must contain at least one checkpoint" });
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }

  return {
    ok: true,
    spec: { name, context, checkpoints },
  };
}

function headingText(block: Block): string {
  switch (block.kind) {
    case "requirements":
      return "### Requirements";
    case "validation":
      return "### Validation";
    case "notes":
      return "### Notes";
    default:
      return block.kind;
  }
}

function joinBody(body: Array<{ line: number; text: string }>): string {
  // Trim leading/trailing blank lines but preserve interior formatting.
  let start = 0;
  let end = body.length;
  while (start < end && body[start].text.trim() === "") start++;
  while (end > start && body[end - 1].text.trim() === "") end--;
  return body
    .slice(start, end)
    .map((l) => l.text)
    .join("\n");
}

function parseCheckpoint(
  heading: Block,
  blocks: Block[],
  index: number,
  violations: Violation[],
): { checkpoint: Checkpoint | null; next: number } {
  const id = (heading.id ?? "").trim();
  if (id === "") {
    violations.push({ line: heading.headingLine, message: "checkpoint heading is missing an id" });
  }

  // Goal: first non-blank line of the checkpoint heading's own body.
  const bodyLines = heading.body;
  let goalIdx = 0;
  while (goalIdx < bodyLines.length && bodyLines[goalIdx].text.trim() === "") goalIdx++;

  let goal = "";
  if (goalIdx >= bodyLines.length) {
    violations.push({ line: heading.headingLine, message: `checkpoint "${id}" is missing a "Goal: <sentence>" line` });
  } else {
    const goalLine = bodyLines[goalIdx];
    const m = goalLine.text.match(GOAL_RE);
    if (!m) {
      violations.push({
        line: goalLine.line,
        message: `checkpoint "${id}" must start with "Goal: <sentence>", got "${goalLine.text}"`,
      });
    } else {
      goal = m[1].trim();
      if (goal === "") {
        violations.push({ line: goalLine.line, message: `checkpoint "${id}" has an empty Goal` });
      }
    }
    // Anything else in the heading body besides blank lines before the next block is a stray line.
    for (let k = 0; k < bodyLines.length; k++) {
      if (k === goalIdx) continue;
      if (bodyLines[k].text.trim() !== "") {
        violations.push({
          line: bodyLines[k].line,
          message: `unexpected text in checkpoint "${id}" heading: "${bodyLines[k].text}"`,
        });
      }
    }
  }

  let requirements: string | undefined;
  let validation: string[] | undefined;
  let validationSeen = false;
  let requirementsSeen = false;
  let notes: string | undefined;

  let j = index + 1;
  while (j < blocks.length && blocks[j].kind !== "checkpoint" && blocks[j].kind !== "title" && blocks[j].kind !== "context") {
    const sub = blocks[j];
    if (sub.kind === "requirements") {
      if (requirementsSeen) {
        violations.push({ line: sub.headingLine, message: `checkpoint "${id}" has more than one "### Requirements"` });
      } else {
        requirementsSeen = true;
        requirements = joinBody(sub.body);
        if (requirements.trim() === "") {
          violations.push({ line: sub.headingLine, message: `checkpoint "${id}" has an empty "### Requirements"` });
        }
      }
    } else if (sub.kind === "validation") {
      if (validationSeen) {
        violations.push({ line: sub.headingLine, message: `checkpoint "${id}" has more than one "### Validation"` });
      } else {
        validationSeen = true;
        validation = extractValidationCommands(sub, id, violations);
      }
    } else if (sub.kind === "notes") {
      if (notes !== undefined) {
        violations.push({ line: sub.headingLine, message: `checkpoint "${id}" has more than one "### Notes"` });
      } else {
        notes = joinBody(sub.body);
      }
    }
    j++;
  }

  if (!requirementsSeen) {
    violations.push({ line: heading.headingLine, message: `checkpoint "${id}" is missing "### Requirements"` });
  }
  if (!validationSeen) {
    violations.push({ line: heading.headingLine, message: `checkpoint "${id}" is missing "### Validation"` });
  }

  if (id === "" || !requirementsSeen || !validationSeen || requirements === undefined || requirements.trim() === "" || validation === undefined || validation.length === 0) {
    return { checkpoint: null, next: j };
  }

  return {
    checkpoint: { id, goal, requirements, validation, notes },
    next: j,
  };
}

function extractValidationCommands(block: Block, checkpointId: string, violations: Violation[]): string[] | undefined {
  const body = block.body;
  let fenceStart = -1;
  let fenceTag = "";
  for (let k = 0; k < body.length; k++) {
    const m = body[k].text.match(FENCE_OPEN_RE);
    if (m) {
      fenceStart = k;
      fenceTag = m[1];
      break;
    }
    if (body[k].text.trim() !== "") {
      violations.push({
        line: body[k].line,
        message: `checkpoint "${checkpointId}" Validation section must contain only a fenced \`validation\` code block`,
      });
    }
  }

  if (fenceStart === -1) {
    violations.push({
      line: block.headingLine,
      message: `checkpoint "${checkpointId}" is missing a fenced \`validation\` code block`,
    });
    return undefined;
  }

  if (fenceTag !== "validation") {
    violations.push({
      line: body[fenceStart].line,
      message: `checkpoint "${checkpointId}" fenced code block must be tagged \`validation\`, got \`${fenceTag || "(none)"}\``,
    });
  }

  let fenceEnd = -1;
  for (let k = fenceStart + 1; k < body.length; k++) {
    if (FENCE_CLOSE_RE.test(body[k].text)) {
      fenceEnd = k;
      break;
    }
  }
  if (fenceEnd === -1) {
    violations.push({ line: body[fenceStart].line, message: `checkpoint "${checkpointId}" validation code block is not closed` });
    return undefined;
  }

  for (let k = fenceEnd + 1; k < body.length; k++) {
    if (body[k].text.trim() !== "") {
      violations.push({
        line: body[k].line,
        message: `checkpoint "${checkpointId}" Validation section must contain only a single fenced code block`,
      });
    }
  }

  const commands = body
    .slice(fenceStart + 1, fenceEnd)
    .map((l) => l.text)
    .filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));

  if (commands.length === 0) {
    violations.push({
      line: body[fenceStart].line,
      message: `checkpoint "${checkpointId}" validation block must contain at least one command`,
    });
    return undefined;
  }

  return commands;
}
