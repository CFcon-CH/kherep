import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const driftCheck = path.join(import.meta.dirname, "drift-check.sh").replace(/\\/g, "/");

test("drift normalization compares real output and fails closed", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-drift-normalize-"));
  const harness = path.join(root, "harness.sh");
  fs.writeFileSync(harness, `#!/usr/bin/env bash
set -euo pipefail
SOURCE_SCRIPT="$1"
FUNCTIONS_FILE="$(mktemp)"
sed -n '/^normalize_file() {/,/^}/p' "$SOURCE_SCRIPT" > "$FUNCTIONS_FILE"
sed -n '/^cmp_file() {/,/^}/p' "$SOURCE_SCRIPT" >> "$FUNCTIONS_FILE"
source "$FUNCTIONS_FILE"
rm -f "$FUNCTIONS_FILE"
EXPECTED_DIR="$(mktemp -d)"
trap 'rm -rf "$EXPECTED_DIR"' EXIT
CLAUDE_HOME='C:/Users/ExampleUser/.claude'
repo="$EXPECTED_DIR/repo.txt"
live="$EXPECTED_DIR/live.txt"
out="$EXPECTED_DIR/out.txt"

printf '%s\\n' 'node C:/Users/ExampleUser/.claude/hooks/a.js' > "$repo"
printf '%s\\n\\n' 'node ~/.claude/hooks/a.js' > "$live"
drift=0
cmp_file portable "$repo" "$live" > "$out"
grep -q '^ok' "$out"
[ "$drift" -eq 0 ]

printf '%s\\n' 'different' > "$live"
drift=0
cmp_file changed "$repo" "$live" > "$out"
grep -q '^DRIFT' "$out"
[ "$drift" -eq 1 ]

normalize_file() { return 1; }
drift=0
cmp_file failure "$repo" "$live" > "$out"
grep -q '^NORMALIZE-FAIL' "$out"
[ "$drift" -eq 1 ]

drift=0
cmp_file missing "$EXPECTED_DIR/missing.txt" "$live" > "$out"
grep -q '^MISSING-REPO' "$out"
[ "$drift" -eq 1 ]
`);

  try {
    const result = spawnSync("bash", [harness.replace(/\\/g, "/"), driftCheck], {
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("default all-scope drift checks a selected Codex receipt and leaves project scope alone", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-capacity-drift-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shellPath = (value: string) => value.replace(/\\/g, "/");
  const home = path.join(root, "synthetic-codex");
  const receipt = path.join(home, "orchestra", "parity-receipt.json");
  const config = path.join(home, "config.toml");
  fs.mkdirSync(path.dirname(receipt), { recursive: true });
  const harness = path.join(root, "harness.sh");
  fs.writeFileSync(harness, [
    'set -uo pipefail',
    'HERE="$1"',
    'source "$HERE/profile.sh"',
    'FUNCTIONS_FILE="$(mktemp)"',
    'sed -n \'/^check_advisor_capacity() {/,/^}/p\' "$HERE/drift-check.sh" > "$FUNCTIONS_FILE"',
    'source "$FUNCTIONS_FILE"',
    'rm -f "$FUNCTIONS_FILE"',
    'DRIFT_SCOPE="${DRIFT_SCOPE:-all}"',
    'drift=0',
    'check_advisor_capacity || exit 2',
    'exit "$drift"',
    '',
  ].join("\n"));
  const run = (scope?: string) => {
    const env = { ...process.env, HOME: shellPath(root), CODEX_HOME: shellPath(home), DRIFT_SCOPE: scope };
    const result = spawnSync("bash", [shellPath(harness), shellPath(import.meta.dirname)], { env, encoding: "utf8", timeout: 20_000 });
    assert.ifError(result.error);
    return result;
  };
  const capacity = { status: "managed", maxDepth: 5, maxThreads: 8, concurrencyKey: "max_threads" };
  assert.ok(/^check_advisor_capacity$/m.test(fs.readFileSync(driftCheck, "utf8")), "the all-scope script runs this check");
  assert.equal(run().stdout, "");
  fs.writeFileSync(receipt, '{"schemaVersion":1}');
  assert.match(run().stdout, /"status":"unmanaged"/);
  fs.writeFileSync(receipt, '{"schemaVersion":1,"advisorCapacity":{"status":"opted-out"}}');
  assert.match(run().stdout, /"status":"opted-out"/);
  fs.writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, advisorCapacity: capacity }));
  fs.writeFileSync(config, "agents.max_depth=7\nagents.max_concurrent_threads_per_session=9\n");
  const higher = run();
  assert.equal(higher.status, 0, higher.stderr);
  assert.match(higher.stdout, /"maxDepth":7,"maxThreads":9,"concurrencyKey":"max_concurrent_threads_per_session"/);
  fs.writeFileSync(config, "agents.max_depth=2\nagents.max_threads=8\n");
  const lower = run();
  assert.equal(lower.status, 1, lower.stderr);
  assert.match(lower.stdout, /^DRIFT +codex\/advisor-capacity .*"reason":"limits-mismatch"/m);
  // The script reads the home only from CODEX_HOME; a command-line path is refused.
  const script = path.join(import.meta.dirname, "..", "codex", "scripts", "check-advisor-capacity.mts");
  const withArgument = spawnSync(process.execPath, [script, home], { env: { ...process.env, CODEX_HOME: home }, encoding: "utf8" });
  assert.equal(withArgument.status, 1, withArgument.stderr);
  assert.match(withArgument.stdout, /"reason":"target-unreadable"/);
  fs.writeFileSync(receipt, "{ synthetic-canary");
  const unreadable = run();
  assert.equal(unreadable.status, 1, unreadable.stderr);
  assert.match(unreadable.stdout, /"reason":"receipt-invalid"/);
  assert.doesNotMatch(unreadable.stdout, /synthetic-canary/);
  const project = run("project");
  assert.equal(project.status, 0, project.stderr);
  assert.equal(project.stdout, "");
});
