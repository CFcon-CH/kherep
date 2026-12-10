// The Codex run guard (issue #550): checks over fixture TAP files, the CLI exit
// codes, `run` end to end in a temporary repository, and the shape of the real
// expectation. Fixtures are judged against fixtures/codex-run-guard/expected.json,
// never against codex-run-expected.json, so a legitimate list edit cannot turn
// these tests red. Every spawn captures stdio; nothing leaks into this runner.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { loadExpected, selectedFiles, testCodexPatterns } from "./codex-run-guard.mts";

const repo = path.resolve(import.meta.dirname, "../..");
const guard = path.join(import.meta.dirname, "codex-run-guard.mts");
const fixtures = path.join(import.meta.dirname, "fixtures", "codex-run-guard");
const fixtureExpected = path.join(fixtures, "expected.json");
const BEGIN = "codex-run-guard: observed skips (win32) begin";
const END = "codex-run-guard: observed skips (win32) end";
const HINT = 'codex-run-guard: a legitimate change updates codex/scripts/codex-run-expected.json "win32" in the same pull request:';

function cli(args: string[], env: NodeJS.ProcessEnv = process.env, cwd?: string) {
  return spawnSync(process.execPath, [guard, ...args], { encoding: "utf8", env, cwd });
}
function check(name: string, platform = "win32") {
  return cli(["check", path.join(fixtures, name), "--platform", platform, "--expected", fixtureExpected]);
}
function verdicts(stdout: string): string[] {
  return stdout.split(/\r?\n/).filter((line) => /^codex-run-guard: C\d /.test(line)).map((line) => line.slice("codex-run-guard: ".length));
}
function observedBlock(stdout: string): unknown {
  const lines = stdout.split(/\r?\n/);
  assert.equal(lines.filter((line) => line === BEGIN).length, 1, stdout);
  assert.equal(lines.filter((line) => line === END).length, 1, stdout);
  return JSON.parse(lines.slice(lines.indexOf(BEGIN) + 1, lines.indexOf(END)).join("\n"));
}
function tempRepo(t: TestContext, script: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codex-run-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { "test:codex": script } }));
  return dir;
}
const skip = (name: string, reason: string | null) => JSON.stringify({ name, reason });

test("the real test:codex script parses strictly and every pattern selects a file here", () => {
  const patterns = testCodexPatterns(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
  assert.deepEqual(patterns, ["codex/*.test.mts", "codex/lib/*.test.mts", "codex/hooks/*.test.mts", "codex/scripts/*.test.mts"]);
  for (const pattern of patterns) assert.ok(selectedFiles(repo, pattern).length > 0, `${pattern} selects no file`);
});

test("any other test:codex form is refused instead of half honoured", () => {
  for (const script of ['node --test --test-reporter=tap "codex/*.test.mts"', "node --test codex/*.test.mts",
    'node --test "codex/**/*.test.mts"', 'node --test "../x/*.test.mts"', "node --test"]) {
    assert.throws(() => testCodexPatterns(JSON.stringify({ scripts: { "test:codex": script } })), /^Error: test:codex script form not understood: /, script);
  }
});

test("the baseline passes with one verdict line and no observed block", () => {
  const result = check("baseline.tap");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, "codex-run-guard: win32 tests=5 skipped=3 todo=0 ok\n");
});

test("skip drift is red with a +/- diff, the observed block and the regeneration hint", () => {
  const extra = check("extra-skip.tap");
  assert.equal(extra.status, 1);
  assert.deepEqual(verdicts(extra.stdout), [`C3 extra skip ${skip("the Windows form of the intent entry parses and runs the adapter in pwsh", "pwsh is not on PATH")}`]);
  assert.deepEqual(observedBlock(extra.stdout), JSON.parse(cli(["print", path.join(fixtures, "extra-skip.tap")]).stdout));
  const lines = extra.stdout.split(/\r?\n/);
  const hint = lines.indexOf(HINT);
  assert.equal(hint, lines.indexOf(END) + 1, extra.stdout);
  assert.ok(lines[hint + 1].startsWith("codex-run-guard:   from the CI log: gh run view --job <job-id> --log | cut -f3- | sed -E 's/^[^ ]+ //',"), lines[hint + 1]);
  assert.match(lines[hint + 2], /^codex-run-guard: {3}only on a host that matches the win32 CI image \(.*\): node codex\/scripts\/codex-run-guard\.mts run --platform win32 --tap .*, then node codex\/scripts\/codex-run-guard\.mts print /);
  const missing = check("missing-skip.tap");
  assert.deepEqual(verdicts(missing.stdout), [`C3 missing skip ${skip("alpha posix only", null)}`]);
  assert.ok(observedBlock(missing.stdout));
  assert.ok(missing.stdout.includes(HINT), missing.stdout);
  assert.deepEqual(verdicts(check("reason-renamed.tap").stdout), [
    `C3 missing skip ${skip("beta needs pwsh", "pwsh is not on PATH")}`,
    `C3 extra skip ${skip("beta needs pwsh", "pwsh is not installed")}`,
  ]);
});

test("zero selection, count mismatch, todo, fail and suite skip each fail with their own line", (t) => {
  assert.deepEqual(verdicts(check("tests-0.tap").stdout), [
    "C2 tests 0 below floor 5",
    `C3 missing skip ${skip("alpha posix only", null)}`,
    `C3 missing skip ${skip("beta needs pwsh", "pwsh is not on PATH")}`,
    `C3 missing skip ${skip("inner posix only", null)}`,
  ]);
  const count = check("count-mismatch.tap");
  assert.deepEqual(verdicts(count.stdout), ["C4 3 skip records but # skipped 2"]);
  assert.ok(observedBlock(count.stdout));
  const todo = check("todo.tap");
  assert.deepEqual(verdicts(todo.stdout), ["C5 todo 1, TODO records: parked for later"]);
  const failed = check("fail-cancelled.tap");
  assert.deepEqual(verdicts(failed.stdout), ["C6 fail 1", "C6 cancelled 1"]);
  const floor = path.join(tempRepo(t, "node --test"), "floor.json");
  fs.writeFileSync(floor, JSON.stringify({ ...JSON.parse(fs.readFileSync(fixtureExpected, "utf8")), minTests: 99 }));
  const below = cli(["check", path.join(fixtures, "baseline.tap"), "--platform", "win32", "--expected", floor]);
  assert.deepEqual(verdicts(below.stdout), ["C2 tests 5 below floor 99"]);
  for (const result of [below, todo, failed]) {
    assert.equal(result.status, 1);
    assert.ok(!result.stdout.includes(BEGIN), "no observed block when the skip set is as expected");
    assert.ok(!result.stdout.includes("codex-run-expected.json"), "no regeneration hint without a skip check failure");
  }
  const suite = check("suite-skip.tap");
  assert.equal(suite.status, 1);
  assert.deepEqual(verdicts(suite.stdout), ["C7 suite-level skip hides its tests: posix suite"]);
  assert.ok(observedBlock(suite.stdout));
  for (const result of [count, suite]) assert.ok(!result.stdout.includes("codex-run-expected.json"), "no regeneration hint without a C3 line");
});

test("missing, empty or malformed TAP exits 2 and prints no observed block", (t) => {
  const missing = path.join(fixtures, "no-such-file.tap");
  const absent = cli(["check", missing, "--platform", "win32", "--expected", fixtureExpected]);
  assert.equal(absent.status, 2);
  assert.ok(absent.stderr.includes(missing), absent.stderr);
  const empty = path.join(tempRepo(t, "node --test"), "empty.tap");
  fs.writeFileSync(empty, "");
  const cases: [string[], RegExp][] = [
    [["check", empty], /no summary block/],
    [["check", path.join(fixtures, "summary-missing-key.tap")], /no summary block/],
    [["check", path.join(fixtures, "truncated.tap")], /no summary block/],
    [["check", path.join(fixtures, "type-missing.tap")], /record without type: one passes/],
    [["check", path.join(fixtures, "baseline.tap"), "--platform", "darwin"], /no expectation for platform darwin/],
  ];
  for (const [args, message] of cases) {
    const argv = args.includes("--platform") ? args : [...args, "--platform", "win32"];
    const result = cli([...argv, "--expected", fixtureExpected]);
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, message);
    assert.ok(!result.stdout.includes("observed skips"), result.stdout);
  }
  assert.equal(cli(["check"]).status, 2);
});

test("print emits the observed skips in the expected-file entry shape", () => {
  const printed = cli(["print", path.join(fixtures, "baseline.tap")]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.deepEqual(JSON.parse(printed.stdout), loadExpected(fs.readFileSync(fixtureExpected, "utf8")).skips.win32);
});

test("run: a script whose patterns select nothing is red at C1, C2 and C3 (issue acceptance)", (t) => {
  const dir = tempRepo(t, 'node --test "a/*.test.mts" "b/*.test.mts"');
  fs.mkdirSync(path.join(dir, "a"));
  fs.writeFileSync(path.join(dir, "a", "helper.mts"), "export {};\n");
  const result = cli(["run", "--platform", "win32", "--repo", dir, "--tap", "codex-run.tap", "--expected", fixtureExpected], process.env, dir);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(verdicts(result.stdout), [
    "C1 pattern a/*.test.mts selects no file",
    "C1 pattern b/*.test.mts selects no file",
    "C2 tests 0 below floor 5",
    `C3 missing skip ${skip("alpha posix only", null)}`,
    `C3 missing skip ${skip("beta needs pwsh", "pwsh is not on PATH")}`,
    `C3 missing skip ${skip("inner posix only", null)}`,
  ]);
});

function passingRepo(t: TestContext) {
  const dir = tempRepo(t, 'node --test "a/*.test.mts"');
  fs.mkdirSync(path.join(dir, "a"));
  fs.writeFileSync(path.join(dir, "a", "one.test.mts"),
    'import fs from "node:fs";\nimport { test } from "node:test";\ntest("one", () => fs.writeFileSync("ran", "yes"));\n');
  const expected = path.join(dir, "expected.json");
  fs.writeFileSync(expected, JSON.stringify({ minTests: 1, skips: { win32: [], linux: [] } }));
  const tap = path.join(dir, "codex-run.tap");
  fs.writeFileSync(tap, "STALE\n");
  const args = ["run", "--platform", "linux", "--expected", expected];
  return { args, dir, tap };
}

test("run removes a stale TAP file and writes a fresh one", (t) => {
  const { args, dir, tap } = passingRepo(t);
  const result = cli([...args, "--repo", ".", "--tap", "codex-run.tap"], process.env, dir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(fs.readFileSync(tap, "utf8").startsWith("TAP version 13"));
  assert.match(result.stdout, /codex-run-guard: linux tests=1 skipped=0 todo=0 ok/);
});

test("run starts its test child without an inherited NODE_TEST_CONTEXT", (t) => {
  const { args, dir, tap } = passingRepo(t);
  const result = cli([...args, "--repo", dir, "--tap", tap], { ...process.env, NODE_TEST_CONTEXT: "child-v8" }, dir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(fs.readFileSync(tap, "utf8").startsWith("TAP version 13"));
});

test("run without --tap writes its TAP under a per-process name in the temp directory", (t) => {
  const { args, dir } = passingRepo(t);
  const result = cli([...args, "--repo", dir], { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir }, dir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(fs.readFileSync(path.join(dir, `kherep-codex-run-${result.pid}.tap`), "utf8").startsWith("TAP version 13"));
});

test("run passes a failing test status through and gives no verdict", (t) => {
  const { args, dir } = passingRepo(t);
  fs.writeFileSync(path.join(dir, "a", "two.test.mts"), 'import { test } from "node:test";\ntest("two", () => { throw new Error("red"); });\n');
  const result = cli([...args, "--repo", dir, "--tap", "codex-run.tap"], process.env, dir);
  assert.equal(result.status, 1);
  assert.ok(!result.stdout.includes("codex-run-guard:"), result.stdout);
});

test("run refuses a repository other than its checkout or launch directory before starting tests", (t) => {
  const { args, dir, tap } = passingRepo(t);
  const foreign = passingRepo(t);
  const result = cli([...args, "--repo", foreign.dir, "--tap", tap], process.env, dir);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /--repo .* launching directory/);
  assert.equal(fs.readFileSync(tap, "utf8"), "STALE\n");
  assert.equal(fs.existsSync(path.join(foreign.dir, "ran")), false);
});

test("run refuses a foreign named TAP before starting tests or changing files", (t) => {
  const { args, dir, tap } = passingRepo(t);
  const foreign = passingRepo(t);
  const result = cli([...args, "--repo", dir, "--tap", foreign.tap], process.env, dir);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /--tap .*codex-run\.tap/);
  assert.equal(fs.readFileSync(tap, "utf8"), "STALE\n");
  assert.equal(fs.readFileSync(foreign.tap, "utf8"), "STALE\n");
  assert.equal(fs.existsSync(path.join(dir, "ran")), false);
});

test("run refuses a linked TAP and leaves its target intact", (t) => {
  const { args, dir, tap } = passingRepo(t);
  const target = path.join(dir, "keep");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "marker"), "KEEP\n");
  fs.unlinkSync(tap);
  // Junctions let the same check exercise a link on Windows without file-symlink privileges.
  fs.symlinkSync(target, tap, process.platform === "win32" ? "junction" : "dir");
  const result = cli([...args, "--repo", dir, "--tap", tap], process.env, dir);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /TAP destination .*ordinary file/);
  assert.equal(fs.lstatSync(tap).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(target, "marker"), "utf8"), "KEEP\n");
  assert.equal(fs.existsSync(path.join(dir, "ran")), false);
});

test("run refuses a directory at the canonical TAP filename", (t) => {
  const { args, dir, tap } = passingRepo(t);
  fs.unlinkSync(tap);
  fs.mkdirSync(tap);
  const result = cli([...args, "--repo", dir, "--tap", tap], process.env, dir);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /TAP destination .*ordinary file/);
  assert.equal(fs.lstatSync(tap).isDirectory(), true);
  assert.equal(fs.existsSync(path.join(dir, "ran")), false);
});

test("run preserves a report destination created after the tests start", (t) => {
  const { args, dir, tap } = passingRepo(t);
  fs.writeFileSync(path.join(dir, "a", "one.test.mts"),
    'import fs from "node:fs";\nimport { test } from "node:test";\ntest("one", () => { fs.writeFileSync("codex-run.tap", "KEEP\\n", { flag: "wx" }); });\n');
  const result = cli([...args, "--repo", dir, "--tap", tap], process.env, dir);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /EEXIST/);
  assert.equal(fs.readFileSync(tap, "utf8"), "KEEP\n");
  assert.doesNotMatch(result.stdout, /todo=0 ok/);
});

test("run reports a blocked report destination when the tests also fail", (t) => {
  const { args, dir, tap } = passingRepo(t);
  fs.writeFileSync(path.join(dir, "a", "one.test.mts"),
    'import fs from "node:fs";\nimport { test } from "node:test";\ntest("one", () => { fs.writeFileSync("codex-run.tap", "KEEP\\n", { flag: "wx" }); throw new Error("red"); });\n');
  const result = cli([...args, "--repo", dir, "--tap", tap], process.env, dir);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /codex-run-guard: .*EEXIST/);
  assert.equal(fs.readFileSync(tap, "utf8"), "KEEP\n");
  assert.doesNotMatch(result.stdout, /codex-run-guard:/);
});

test("run from its own checkout still refuses a TAP name other than codex-run.tap", (t) => {
  const { args, dir } = passingRepo(t);
  const elsewhere = path.join(dir, "elsewhere.tap");
  const result = cli([...args, "--repo", repo, "--tap", elsewhere], process.env, dir);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /--tap must name codex-run\.tap/);
  assert.equal(fs.existsSync(elsewhere), false);
  assert.equal(fs.existsSync(path.join(dir, "ran")), false);
});

test("run accepts the exact Actions runner temp TAP name only within GitHub Actions", (t) => {
  const { args, dir, tap } = passingRepo(t);
  const runner = passingRepo(t);
  const temp = path.join(dir, "os-temp");
  fs.mkdirSync(temp);
  const env = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp, RUNNER_TEMP: runner.dir };
  const runnerArgs = [...args, "--repo", dir, "--tap", runner.tap];
  const outsideActions = cli(runnerArgs, { ...env, GITHUB_ACTIONS: "false" }, dir);
  assert.equal(outsideActions.status, 2, outsideActions.stdout + outsideActions.stderr);
  assert.equal(fs.readFileSync(runner.tap, "utf8"), "STALE\n");
  assert.equal(fs.existsSync(path.join(dir, "ran")), false);
  const inActions = cli(runnerArgs, { ...env, GITHUB_ACTIONS: "true" }, dir);
  assert.equal(inActions.status, 0, inActions.stdout + inActions.stderr);
  assert.match(fs.readFileSync(runner.tap, "utf8"), /# pass 1/);
  assert.equal(fs.readFileSync(tap, "utf8"), "STALE\n");
  assert.deepEqual(fs.readdirSync(temp), []);
});

test("run accepts the exact named TAP in OS temp without GitHub Actions", (t) => {
  const { args, dir, tap } = passingRepo(t);
  const temp = passingRepo(t);
  const env = { ...process.env, TMPDIR: temp.dir, TEMP: temp.dir, TMP: temp.dir, GITHUB_ACTIONS: "false" };
  const result = cli([...args, "--repo", dir, "--tap", temp.tap], env, dir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(fs.readFileSync(temp.tap, "utf8"), /# pass 1/);
  assert.equal(fs.readFileSync(tap, "utf8"), "STALE\n");
});

function timedRun(dir: string, tap: string, minTests = 1) {
  // The fixture opts in through the internal runner. The CLI platform gate
  // stays active and the coverage producer can run this fixture on Linux.
  const script = `
    const [guard, tap, repo, minTests] = process.argv.slice(1);
    const { runGuard } = await import(guard);
    process.exitCode = await runGuard(tap, {
      repo, platform: "linux", patterns: ["a/*.test.mts"],
      expected: { minTests: Number(minTests), skips: { linux: [] } },
    }, true);
  `;
  return spawnSync(process.execPath, ["--input-type=module", "--eval", script, pathToFileURL(guard).href, tap, fs.realpathSync(dir), String(minTests)], {
    encoding: "utf8", timeout: 20_000, env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir },
  });
}

function assertTimedExit(result: ReturnType<typeof timedRun>, dir: string, code: number): void {
  assert.doesNotMatch(result.stdout, /codex-worker-timing:/);
  const diagnostics = result.stderr.split(/\r?\n/).filter(line => line.startsWith("codex-worker-timing:"));
  assert.equal(diagnostics.length, 3, result.stderr);
  const started = diagnostics[0].match(/^codex-worker-timing: start file=a\/one\.test\.mts pid=(\d+) ppid=(\d+)$/);
  assert.ok(started, result.stderr);
  assert.match(diagnostics[1], new RegExp(`^codex-worker-timing: exit file=a/one\\.test\\.mts pid=${started[1]} ppid=${started[2]} wall-ms=\\d+ cpu-ms=\\d+ code=${code}$`));
  assert.equal(diagnostics[2], "codex-worker-timing: selected=1 started=1 exited=1 active=0 omitted=0");
  assert.equal(result.stderr.includes(dir), false);
  assert.ok(!fs.readdirSync(dir).some(name => name.startsWith("kherep-codex-worker-")));
}

test("timed run reports worker exit, refreshes TAP, and accepts a passing run", (t) => {
  const { dir, tap } = passingRepo(t);
  const result = timedRun(dir, tap);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /codex-run-guard: linux tests=1 skipped=0 todo=0 ok/);
  assert.match(fs.readFileSync(tap, "utf8"), /# pass 1/);
  assertTimedExit(result, dir, 0);
});

test("timed run passes a failing child status through and cleans up timings", (t) => {
  const { dir, tap } = passingRepo(t);
  fs.writeFileSync(path.join(dir, "a", "one.test.mts"),
    'import { test } from "node:test";\ntest("one", () => { throw new Error("red"); });\n');
  const result = timedRun(dir, tap);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /codex-run-guard:/);
  assert.match(fs.readFileSync(tap, "utf8"), /# fail 1/);
  assertTimedExit(result, dir, 1);
});

test("timed run applies the TAP guard after the worker exits successfully", (t) => {
  const { dir, tap } = passingRepo(t);
  const result = timedRun(dir, tap, 2);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(verdicts(result.stdout), ["C2 tests 1 below floor 2"]);
  assert.match(fs.readFileSync(tap, "utf8"), /# fail 0/);
  assertTimedExit(result, dir, 0);
});

test("run refuses an unknown platform before starting any test", (t) => {
  const { args, dir, tap } = passingRepo(t);
  const run = args.map((arg) => (arg === "linux" ? "darwin" : arg));
  const result = cli([...run, "--repo", dir, "--tap", tap], process.env, dir);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no expectation for platform darwin/);
  assert.equal(fs.readFileSync(tap, "utf8"), "STALE\n");
});

test("the real expectation has exactly the win32 and linux lists in the entry shape", () => {
  const text = fs.readFileSync(path.join(import.meta.dirname, "codex-run-expected.json"), "utf8");
  const raw = JSON.parse(text) as { measured: Record<string, unknown>; skips: Record<string, Record<string, unknown>[]> };
  const expected = loadExpected(text);
  assert.ok(Number.isInteger(expected.minTests) && expected.minTests > 0);
  assert.deepEqual(Object.keys(raw.skips).sort(), ["linux", "win32"]);
  assert.deepEqual(Object.keys(raw.measured).sort(), ["linux", "win32"]);
  for (const entries of Object.values(raw.skips)) {
    for (const entry of entries) assert.deepEqual(Object.keys(entry), ["name", "reason"]);
  }
});

// Synthetic TAP combines the Linux MCP baseline, the measured shallow-history
// skips, and the Windows-only Terra readiness fixture's platform skip.
test("the Linux MCP transport run has no retired PowerShell broker-shell skip", (t) => {
  const observed: [string, string | null][] = [
    ["a stalled Windows optional ACL write cannot hold a validated cold-cache hit", null],
    ["a Windows writer delayed during ACL verification cannot replace a newer slot", null],
    ["a Windows cache slot can refresh after the previous writer dies", null],
    ["an older Windows completion starting late leaves the newer same-key rank slot intact", null],
    ["Windows cache helper accepts a literal UTF-8 frame and rejects malformed requests", null],
    ["Windows ACL timeouts still leave the broker and optional write inside the recall deadline", null],
    ["a later hook fixture sees the original default and named child-process exports", null],
    ["native cmd passes the packaged marketplace path as one benign argument", null],
    ["codex execpolicy loads the Windows launcher rule and allows only msg subcommands", "codex is not on PATH"],
    ["codex execpolicy loads the macOS launcher rule and allows only msg subcommands", "codex is not on PATH"],
    ["execpolicy checks the macOS rule without allowing other verbs or compound commands", "codex is not on PATH"],
    ["execpolicy checks the Windows path on current host rule without allowing other verbs or compound commands", "codex is not on PATH"],
    ["recognizes complete preserved upgrade artifacts while rejecting modified guards", "External preserved upgrade fixture not supplied"],
    ["native selection rejects Windows-unrepresentable bindings without changing old three-field compatibility", null],
    ["native CA path survives the actual Windows command shell", null],
    ["every new native command argument rejects Windows expansion bytes before emission", null],
    ["resolveWorkspace turns an MSYS drive path into the Windows drive", null],
    ["the ba8cf9b9 predecessor is byte-exact and covers every closure file changed since", "no git history"],
    ["the exact public predecessor upgrades to Terra without touching config or allowing broker drift", "no git history"],
    ["the exact Windows Terra closure upgrades to macOS with rollback and drift refusal", "no predecessor history"],
    ["the exact public closure upgrades to the renamed transport with drift refusal and rollback", "no predecessor history"],
    ["full install retires the previous Codex transport and keeps operator-edited files", "no predecessor history"],
    ["native Windows Codex projection warns once for an absent or unusable app session", null],
  ];
  const lines = Array.from({ length: 802 }, (_, index) => `ok ${index + 1} - synthetic passing test ${index + 1}\n  ---\n  type: 'test'\n  ...`);
  for (const [index, [name, reason]] of observed.entries())
    lines.push(`ok ${803 + index} - ${name} # SKIP${reason ? ` ${reason}` : ""}\n  ---\n  type: 'test'\n  ...`);
  const tap = path.join(tempRepo(t, "node --test"), "hosted-linux.tap");
  fs.writeFileSync(tap, ["TAP version 13", ...lines, "1..825", "# tests 825", "# suites 0", "# pass 802",
    "# fail 0", "# cancelled 0", "# skipped 23", "# todo 0", "# duration_ms 1", ""].join("\n"));
  const result = cli(["check", tap, "--platform", "linux"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, "codex-run-guard: linux tests=825 skipped=23 todo=0 ok\n");
});

test("a summary that contradicts its records is red at C8, with no observed block and no hint (issue #578)", () => {
  const cases: [string, string, string[]][] = [
    ["pass-inflated.tap", "win32", ["C8 2 passing records but # pass 999"]],
    ["tests-deflated.tap", "linux", ["C8 7 test records but # tests 6"]],
    ["suites-miscounted.tap", "win32", ["C8 0 suite records but # suites 1"]],
    ["not-ok-hidden.tap", "win32", ["C8 1 passing records but # pass 2", "C8 1 failing records but # fail 0 + # cancelled 0"]],
    ["plan-miscounted.tap", "win32", ["C8 4 top-level records but 1..5"]],
  ];
  for (const [name, platform, lines] of cases) {
    const result = check(name, platform);
    assert.equal(result.status, 1, name);
    assert.deepEqual(verdicts(result.stdout), lines, name);
    assert.ok(!result.stdout.includes("observed skips") && !result.stdout.includes("codex-run-expected.json"), result.stdout);
  }
  const nested = check("nested-suite.tap", "linux");
  assert.equal(nested.status, 0, nested.stdout + nested.stderr);
  assert.equal(nested.stdout, "codex-run-guard: linux tests=7 skipped=0 todo=0 ok\n");
});
