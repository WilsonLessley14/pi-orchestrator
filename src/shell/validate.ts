// Imperative shell. Run a checkpoint's validation commands and report whether
// they all pass. This is the OBJECTIVE completion gate for the builder: after
// the builder claims DONE (see core/completion.ts), the shell runs these here —
// in our own Node process — before accepting the checkpoint.
//
// Note on the bash-guard: validation was deliberately moved OFF the orchestrator
// model (it can't safely parse arbitrary shell) and ONTO the reviewer. This
// runner does NOT reintroduce that problem — the orchestrator model never sees
// or drives these commands. Our controlled shell runs them; the model only
// receives the pass/fail summary. The reviewer still runs its own validation for
// the review verdict; this is a cheaper pre-check so we don't hand obviously
// broken work forward.
//
// Each command is one line of the spec's `validation` fence (Checkpoint.
// validation: string[]) and must exit 0. We run each via `sh -c` so pipelines,
// redirects, and `&&` work exactly as the reviewer would run them.

import { execFile } from "node:child_process";

export interface ValidationResult {
  /** True iff every command exited 0. */
  ok: boolean;
  /** Per-command outcomes, in order (stops at the first failure). */
  results: Array<{ command: string; code: number | null; output: string }>;
}

// Cap captured output per command so a chatty test suite can't blow up the
// builder's follow-up prompt (these are small local models — context is scarce).
const OUTPUT_BUDGET = 2000;
// Per-command wall-clock cap. A validation command that hangs shouldn't wedge
// the whole run; treat a timeout as a failure with a clear message.
const COMMAND_TIMEOUT_MS = 5 * 60 * 1000;

function tail(s: string, budget = OUTPUT_BUDGET): string {
  const t = s.trimEnd();
  return t.length > budget ? "…" + t.slice(-budget) : t;
}

// Run one command via `sh -c`. Resolves with its exit code and combined
// stdout+stderr tail. Never rejects — a non-zero exit / timeout is data, not an
// error, so the gate can decide what to do.
function runOne(command: string, cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    execFile(
      "sh",
      ["-c", command],
      { cwd, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        const output = tail(`${stdout ?? ""}${stderr ?? ""}`);
        if (!err) {
          resolve({ code: 0, output });
          return;
        }
        // execFile's error carries `code` (exit status) or `killed` (timeout).
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
        if (e.killed) {
          resolve({ code: null, output: `${output}\n[timed out after ${COMMAND_TIMEOUT_MS / 1000}s]`.trim() });
          return;
        }
        const code = typeof e.code === "number" ? e.code : 1;
        resolve({ code, output });
      },
    );
  });
}

// Run the checkpoint's validation commands in order, stopping at the first
// failure (a later command usually depends on an earlier one passing). Returns
// ok=true only if every command exited 0. An empty command list is ok (nothing
// to check) — the reviewer still judges requirements.
export async function runValidation(commands: string[], cwd: string): Promise<ValidationResult> {
  const results: ValidationResult["results"] = [];
  for (const command of commands) {
    const { code, output } = await runOne(command, cwd);
    results.push({ command, code, output });
    if (code !== 0) return { ok: false, results };
  }
  return { ok: true, results };
}

// Format a failed ValidationResult into a compact block for the builder's
// follow-up nudge: the failing command, its exit code, and its output tail.
export function formatFailures(result: ValidationResult): string {
  const failing = result.results.filter((r) => r.code !== 0);
  return failing
    .map((r) => `$ ${r.command}\n[exit ${r.code ?? "timeout"}]\n${r.output}`)
    .join("\n\n");
}
