// The selected test run of the Codex run guard: a timing setup that cannot
// start, a missing working directory, and test children that a signal ends.
// Each case runs in its own Node process, so a stubbed child_process export
// never reaches this runner. Every spawn captures stdio.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

const selection = pathToFileURL(path.join(import.meta.dirname, "codex-run-selection.mts")).href;

const driver = `
import cp from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const [selection, scenario, repo, tap, out] = process.argv.slice(1);
if (scenario === "plain-signal") cp.spawnSync = () => ({ status: null, signal: "SIGKILL" });
if (scenario === "timed-signal") {
  cp.spawn = () => {
    const child = Object.assign(new EventEmitter(), { pid: 4242 });
    setImmediate(() => child.emit("close", null, "SIGKILL"));
    return child;
  };
}
syncBuiltinESMExports();
const { runSelectedTests } = await import(selection);
const selectFiles = () => {
  if (scenario === "timing-setup") throw new Error("synthetic selection failure");
  return ["a/one.test.mts"];
};
try {
  const result = await runSelectedTests({ tap, repo, patterns: ["a/*.test.mts"], selectFiles,
    withTiming: scenario === "timing-setup" || scenario === "timed-signal", isolateWindowsAcl: false });
  fs.writeFileSync(out, JSON.stringify({ result }));
} catch (error) {
  fs.writeFileSync(out, JSON.stringify({ code: error.code }));
}
`;

function run(t: TestContext, scenario: string, repoName?: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-run-selection-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "a"));
  fs.writeFileSync(path.join(dir, "a", "one.test.mts"), 'import { test } from "node:test";\ntest("one", () => {});\n');
  const tap = path.join(dir, "codex-run.tap");
  const out = path.join(dir, "result.json");
  const repo = repoName ? path.join(dir, repoName) : dir;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", driver, selection, scenario, repo, tap, out], {
    cwd: dir, encoding: "utf8", timeout: 20_000, env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir },
  });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  const left = fs.readdirSync(dir).filter(name => /^kherep-codex-(?:report|worker)-/.test(name));
  assert.deepEqual(left, [], "no report stage or timing directory is left");
  const outcome = JSON.parse(fs.readFileSync(out, "utf8")) as { result?: string | number; code?: string };
  return { child, outcome, tap };
}

test("a timing setup that cannot start still runs the selection untimed", t => {
  const { child, outcome, tap } = run(t, "timing-setup");
  assert.equal(typeof outcome.result, "string");
  assert.ok(String(outcome.result).startsWith("TAP version 13"), String(outcome.result));
  assert.match(child.stderr, /^codex-worker-timing: setup unavailable$/m);
  assert.equal(fs.readFileSync(tap, "utf8"), outcome.result);
});

test("a missing repository directory rejects the run and removes its report stage", t => {
  const { outcome, tap } = run(t, "missing-repo", "missing");
  assert.deepEqual(outcome, { code: "ENOENT" });
  assert.equal(fs.existsSync(tap), false);
});

test("an untimed child that a signal ends fails without a report", t => {
  const { child, outcome, tap } = run(t, "plain-signal");
  assert.deepEqual(outcome, { result: 1 });
  assert.doesNotMatch(child.stderr, /codex-run-guard:/);
  assert.equal(fs.existsSync(tap), false);
});

test("a timed child that a signal ends fails and still reports its timing summary", t => {
  const { child, outcome, tap } = run(t, "timed-signal");
  assert.deepEqual(outcome, { result: 1 });
  assert.match(child.stderr, /^codex-worker-timing: selected=1 started=0 exited=0 active=0 omitted=0$/m);
  assert.doesNotMatch(child.stderr, /codex-run-guard:/);
  assert.equal(fs.existsSync(tap), false);
});
