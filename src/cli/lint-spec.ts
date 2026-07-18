// Stage-1 spec validation CLI. Pure imperative shell: read file, call the
// exact same parser the extension uses (core/spec.ts), report, exit.
// Exit codes: 0 valid, 1 violations, 2 usage/read error.

import { readFileSync } from "node:fs";
import { parseSpec } from "../core/spec.ts";

const path = process.argv[2];
if (!path) {
  console.error("usage: lint-spec <spec.md>");
  process.exit(2);
}

let text: string;
try {
  text = readFileSync(path, "utf8");
} catch (e) {
  console.error(`lint-spec: cannot read ${path}: ${(e as Error).message}`);
  process.exit(2);
}

const result = parseSpec(text);
if (result.ok) {
  const { spec } = result;
  console.log(`ok: ${spec.name} — ${spec.checkpoints.length} checkpoint(s)`);
  for (const c of spec.checkpoints) {
    console.log(`  ${c.id}: ${c.goal}`);
  }
  process.exit(0);
}

for (const v of result.violations) {
  console.error(`${path}:${v.line}: ${v.message}`);
}
process.exit(1);
