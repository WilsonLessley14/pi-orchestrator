import { test } from "node:test";
import assert from "node:assert/strict";
import { guardBashCommand } from "../src/core/bash-guard.ts";

function allowed(cmd: string) {
  assert.equal(guardBashCommand(cmd).allowed, true, `expected ALLOWED: ${cmd}`);
}
function blocked(cmd: string) {
  const d = guardBashCommand(cmd);
  assert.equal(d.allowed, false, `expected BLOCKED: ${cmd}`);
  assert.ok(d.reason && d.reason.length > 0, "block must carry a reason");
}

test("BLOCKS build/test/run runners — those are the builder/reviewer's job", () => {
  // The orchestrator's bash is read-only diagnosis only; running/building the
  // project (esp. `cargo run`, which executes arbitrary code) is not its role.
  blocked("cargo test");
  blocked("cargo run -- task add x");
  blocked("just validate");
  blocked("npm run test");
  blocked("go build ./...");
  blocked("pytest -q");
});

test("allows read-only inspection", () => {
  allowed("ls -la src");
  allowed("cat src/main.rs");
  allowed("grep -r TODO src");
  allowed("rg foo");
  allowed("find . -name '*.rs'");
  allowed("wc -l src/lib.rs");
  allowed("diff a.rs b.rs");
});

test("allows read-only git subcommands only", () => {
  allowed("git status");
  allowed("git diff");
  allowed("git log --oneline -5");
  blocked("git commit -m 'x'");
  blocked("git add -A");
  blocked("git checkout -- src/main.rs");
  blocked("git apply patch.diff");
});

test("blocks the cat-heredoc / redirect write vector (the actual exploit)", () => {
  blocked("cat > src/main.rs");
  blocked("cat >> src/main.rs");
  blocked("cat <<'EOF' > src/db.rs");
  blocked("echo 'fn main(){}' > src/main.rs");
});

test("blocks write/mutate utilities even though they look innocuous", () => {
  blocked("touch src/new.rs");
  blocked("cp a.rs b.rs");
  blocked("mv a.rs b.rs");
  blocked("sed -i 's/a/b/' src/main.rs");
  blocked("dd if=/dev/zero of=x");
  blocked("install -m 0644 a b");
  blocked("tee src/main.rs");
  blocked("rm -rf src");
  blocked("mkdir foo");
  blocked("vim src/main.rs");
});

test("blocks a write hidden behind an allowed command in a compound", () => {
  // The whole point: `cargo test && cat > f` must NOT pass just because it
  // starts with cargo. Every segment is checked.
  blocked("cargo test && cat > src/main.rs");
  blocked("just lint; echo x > src/y.rs");
  blocked("ls && touch new.rs");
  blocked("cargo build | tee out.rs");
});

test("redirection into a file is blocked regardless of verb", () => {
  blocked("cargo test > results.txt");
  blocked("echo hi > file");
});

test("tolerates the stderr-merge redirect forms (not file writes)", () => {
  allowed("grep foo bar 2>&1");
  allowed("cat src/main.rs 2>&1");
});

test("strips leading env-assignments before reading the verb", () => {
  allowed("GREP_COLOR=always grep foo bar");
  blocked("FOO=bar touch x");
});

test("blocks empty / unparseable commands", () => {
  blocked("");
  blocked("   ");
});

test("blocks unknown verbs (allowlist is closed)", () => {
  blocked("./my-script.sh");
  blocked("bash evil.sh");
  blocked("curl http://x");
  blocked("chmod +x foo");
});

test("blocks interpreters that could execute/write (python/node) — read-only only", () => {
  // These run arbitrary code; the orchestrator is read-only, so they're out.
  blocked("python3 run_tests.py");
  blocked("node --test");
  blocked("sh -c 'echo hi'");
});
