// Pure. The orchestrator is allowed a `bash` tool ONLY to run validation
// commands — never to author code. The pi --tools allowlist can't express
// "bash but not writing" (bash is one tool), and the model was observed using
// `cat > file` to implement directly. This guard closes that gap: an allowlist
// of known validation/read verbs. Anything whose command isn't clearly one of
// those is blocked, so a novel write trick can't slip through — the safe
// failure mode is a legit command being rejected until its verb is added.
//
// The shell wires this into pi's on("tool_call") hook (which can block a tool
// before it runs). This file only decides; it never executes anything.

// First tokens we accept. Validation/build/test runners + read-only inspection.
// Deliberately conservative: add a verb here when a real validation command
// needs it, rather than loosening the matcher.
const ALLOWED_VERBS = new Set<string>([
  // build / test / lint runners
  "cargo", "just", "make", "npm", "pnpm", "yarn", "node", "go", "python", "python3",
  "pytest", "ruff", "mypy", "tsc", "deno", "bun", "rustc", "clippy-driver",
  // read-only inspection
  "ls", "cat", "grep", "rg", "find", "head", "tail", "wc", "file", "stat",
  "echo", "true", "false", "test", "[", "pwd", "which", "env",
]);

// git is allowed only for read-only subcommands — `git status/diff/log/show`
// inspect, but `git commit/add/checkout/apply` mutate.
const ALLOWED_GIT_SUBCOMMANDS = new Set<string>([
  "status", "diff", "log", "show", "branch", "ls-files", "rev-parse", "describe",
]);

export interface GuardDecision {
  allowed: boolean;
  reason?: string;
}

// Split a command line into the segments a shell would run sequentially, on
// the operators that chain commands: && || | ; & and newlines. Redirections
// are NOT operators here — they're handled separately (and rejected).
function splitSegments(command: string): string[] {
  // Neutralize fd-dup redirects (2>&1, >&2) first so their `&` isn't mistaken
  // for a background/chain operator when we split on shell operators.
  const safe = command.replace(/\d?>&\d?/g, " ");
  return safe
    .split(/(?:&&|\|\||[|;&\n])/g)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// The first bare word of a segment (the verb). Strips a leading env-assignment
// prefix like `FOO=bar cargo test` and leading subshell/paren noise.
function firstVerb(segment: string): string {
  let s = segment.replace(/^\(+/, "").trim();
  // drop leading VAR=value assignments
  while (/^[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+/.test(s)) {
    s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+/, "");
  }
  const m = s.match(/^(\S+)/);
  return m ? m[1] : "";
}

// Redirection into a file is a write vector regardless of the verb
// (`cargo test > src/x.rs`). Any > or >> that isn't the stderr-merge `2>&1`
// / `>&2` form is treated as a file write and rejected.
function hasFileRedirection(command: string): boolean {
  // Remove the harmless fd-dup forms first, then look for any remaining >.
  const withoutFdDup = command.replace(/\d?>&\d?/g, "");
  return /(^|[^0-9])>>?/.test(withoutFdDup);
}

export function guardBashCommand(command: string): GuardDecision {
  const trimmed = command.trim();
  if (trimmed === "") return { allowed: false, reason: "empty command" };

  if (hasFileRedirection(command)) {
    return {
      allowed: false,
      reason:
        "output redirection (> / >>) is blocked — the orchestrator may not write files. " +
        "Send code changes to the builder via builder_run / builder_message.",
    };
  }

  const segments = splitSegments(command);
  for (const seg of segments) {
    const verb = firstVerb(seg);
    if (verb === "") {
      return { allowed: false, reason: `could not parse a command verb from: ${seg}` };
    }

    if (verb === "git") {
      const sub = seg.replace(/^git\s+/, "").match(/^(\S+)/)?.[1] ?? "";
      if (!ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
        return {
          allowed: false,
          reason: `git ${sub} is not an allowed read-only git subcommand`,
        };
      }
      continue;
    }

    if (!ALLOWED_VERBS.has(verb)) {
      return {
        allowed: false,
        reason:
          `"${verb}" is not an allowed validation command. The orchestrator's bash is for ` +
          `running a checkpoint's validation commands only, not for editing code or files. ` +
          `Route implementation through the builder (builder_run / builder_message).`,
      };
    }
  }

  return { allowed: true };
}
