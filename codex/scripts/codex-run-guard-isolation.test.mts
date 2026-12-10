import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { parseTap } from "./codex-run-tap.mts";

const guard = path.join(import.meta.dirname, "codex-run-guard.mts");
const ACL_CACHE = "codex/hooks/kb-recall-cache.test.mts";
const ACL_HOOKS = "codex/hooks/kb-recall-hooks.test.mts";
const ACL_SLOTS = "codex/hooks/kb-recall-cache-slot-semantics.test.mts";
const OTHER = "codex/ordinary.test.mts";
const SKIP = { name: "synthetic conditional check", reason: "fixture skip reason" };

// Observe real children and introduce faults only into their synthetic TAP receipts.
const badExitWrapper = [
  'const cp = require("node:child_process");',
  'const result = cp.spawnSync(process.execPath, process.argv.slice(1), {stdio:"inherit"});',
  'process.exitCode = result.status === 0 ? 17 : 19;',
].join(" ");
const driver = [
  'import cp from "node:child_process";',
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { syncBuiltinESMExports } from "node:module";',
  'const [guard, repo, tap, fault, host] = process.argv.slice(1);',
  'const real = cp.spawn;',
  'cp.spawn = function(file, args, options) {',
  '  const paths = args.filter(arg => arg.endsWith(".test.mts"));',
  '  const report = args.find(arg => arg.startsWith("--test-reporter-destination=") && !arg.endsWith("=stdout")).split("=").slice(1).join("=");',
  '  fs.appendFileSync("children.jsonl", JSON.stringify({ paths, report, serial: args.includes("--test-concurrency=1") }) + "\\n");',
  '  const phase = paths.join(",").includes("kb-recall-cache.test.mts") ? "acl" : paths.includes("codex/ordinary.test.mts") ? "rest" : "one";',
  '  const wrapper = ' + JSON.stringify(badExitWrapper) + ';',
  '  const child = real(file, fault === "bad-exit-" + phase ? ["--eval", wrapper, "--", ...args] : args, options);',
  '  child.once("close", () => {',
  '    if (fault === "omit-" + phase) fs.unlinkSync(report);',
  '    if (fault === "malformed-" + phase) fs.writeFileSync(report, "TAP version 13\\n1..1\\n");',
  '    if (fault === "empty-" + phase) fs.writeFileSync(report, "TAP version 13\\n1..0\\n# tests 0\\n# suites 0\\n# pass 0\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 0\\n");',
  '    if (fault === "bad-index-" + phase) {',
  '      const raw = fs.readFileSync(report, "utf8");',
  '      fs.writeFileSync(report, raw.replace(/^(ok|not ok) 1(?= )/m, "$1 2"));',
  '    }',
  '    if (fault === "balanced-mismatch" && phase !== "one") {',
  '      const raw = fs.readFileSync(report, "utf8");',
  '      const corrupted = raw.replace(/^# pass (\\d+)$/m, (_, count) => "# pass " + (Number(count) + (phase === "acl" ? 1 : -1)));',
  '      fs.writeFileSync(report, corrupted);',
  '    }',
  '    if (fs.existsSync(report)) fs.copyFileSync(report, path.basename(report));',
  '  });',
  '  return child;',
  '};',
  'syncBuiltinESMExports();',
  'const { runGuard, loadExpected, testCodexPatterns } = await import(guard);',
  'const patterns = testCodexPatterns(fs.readFileSync("package.json", "utf8"));',
  'const expected = loadExpected(fs.readFileSync("expected.json", "utf8"));',
  'try { process.exitCode = await runGuard(tap, { repo, platform: "win32", patterns, expected }, true, host); }',
  'catch (error) { console.error(String(error)); process.exitCode = 2; }',
].join("\n");

interface ChildRun { paths: string[]; report: string; serial: boolean }

function fixture(t: TestContext, fault = "", host = "win32") {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const repo = fs.mkdtempSync(path.join(tempRoot, "kherep-guard-phases-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(repo)), tempRoot);
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const tap = path.join(repo, "run.tap");
  const expected = path.join(repo, "expected.json");
  fs.mkdirSync(path.join(repo, "codex", "hooks"), { recursive: true });
  const patterns = '"codex/*.test.mts" "codex/hooks/*.test.mts"' + (fault === "duplicate-pattern" ? ' "codex/hooks/*.test.mts"' : "");
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { "test:codex": "node --test " + patterns } }));
  const minTests = fault === "empty-acl" ? 1 : fault === "empty-rest" ? 4 : 5;
  fs.writeFileSync(expected, JSON.stringify({ minTests, skips: { win32: fault === "empty-acl" ? [] : [SKIP] } }));
  fs.writeFileSync(tap, "STALE\n");
  const rows = [[ACL_CACHE, "cache"], [ACL_HOOKS, "hooks"], [ACL_SLOTS, "slots"], [OTHER, "rest"]];
  for (const [file, label] of rows) {
    if (fault === "missing-required-" + label || fault === "no-selection") continue;
    const tests = [
      'import fs from "node:fs";',
      'import { test } from "node:test";',
      "test(" + JSON.stringify(label) + ", async () => {",
      '  fs.appendFileSync("order.log", ' + JSON.stringify(label + " start\n") + ");",
      "  await new Promise(resolve => setTimeout(resolve, 30));",
      '  fs.appendFileSync("order.log", ' + JSON.stringify(label + " end\n") + ");",
      fault === "fail-" + label ? '  throw new Error("synthetic phase failure");' : "",
      "});",
      label === "hooks" ? "test(" + JSON.stringify(SKIP.name) + ", { skip: " + JSON.stringify(SKIP.reason) + " }, () => {});" : "",
      "",
    ];
    fs.writeFileSync(path.join(repo, file), tests.join("\n"));
  }
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", driver,
    pathToFileURL(guard).href, repo, tap, fault, host], {
    cwd: repo, encoding: "utf8", timeout: 20_000, env: { ...process.env, TEMP: repo, TMP: repo, TMPDIR: repo },
  });
  assert.equal(result.error, undefined);
  const commands = path.join(repo, "children.jsonl");
  const children: ChildRun[] = fs.existsSync(commands)
    ? fs.readFileSync(commands, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  for (const child of children) {
    const stage = path.dirname(child.report);
    assert.equal(path.dirname(stage), repo);
    assert.equal(fs.existsSync(stage), false, "report stage must be removed after every result");
  }
  return { repo, tap, expected, result, children };
}

function phaseSummary(repo: string, child: ChildRun) {
  return parseTap(fs.readFileSync(path.join(repo, path.basename(child.report)), "utf8")).summary;
}

test("Windows runs the ACL fixtures and exact-slot tests serially and keeps full TAP for check and print", t => {
  const { repo, result, children, tap, expected } = fixture(t);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(children.map(({ paths, serial }) => ({ paths, serial })), [
    { paths: [ACL_CACHE, ACL_HOOKS, ACL_SLOTS], serial: true },
    { paths: [OTHER], serial: false },
  ]);
  const order = fs.readFileSync(path.join(repo, "order.log"), "utf8").trimEnd().split("\n");
  const labels = order.filter((_, index) => index % 2 === 0).map(line => line.slice(0, -" start".length));
  // The native runner may reorder files; every ACL child must finish before the next begins.
  assert.deepEqual(order, labels.flatMap(label => [label + " start", label + " end"]));
  assert.deepEqual(labels.slice(0, -1).sort(), ["cache", "hooks", "slots"]);
  assert.equal(labels.at(-1), "rest");
  assert.deepEqual(children.map(child => phaseSummary(repo, child).tests), [4, 1]);
  assert.equal(new Set(children.map(child => path.dirname(child.report))).size, 1);
  const full = fs.readFileSync(tap, "utf8");
  assert.deepEqual(full.match(/^ok \d+ -/gm), ["ok 1 -", "ok 2 -", "ok 3 -", "ok 4 -", "ok 5 -"]);
  const expectedRecords = labels.flatMap(label => label === "hooks" ? [label, SKIP.name] : [label]);
  assert.deepEqual(parseTap(full).records.map(record => record.name), expectedRecords);
  assert.match(result.stderr, /codex-worker-timing: selected=3 started=3 exited=3 active=0 omitted=0/);
  assert.match(result.stderr, /codex-worker-timing: selected=1 started=1 exited=1 active=0 omitted=0/);
  const printed = spawnSync(process.execPath, [guard, "print", tap], { encoding: "utf8" });
  assert.equal(printed.status, 0, printed.stderr);
  assert.deepEqual(JSON.parse(printed.stdout), [SKIP]);
  const checked = spawnSync(process.execPath, [guard, "check", tap, "--platform", "win32", "--repo", repo, "--expected", expected], { encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /win32 tests=5 skipped=1 todo=0 ok/);
});

for (const fault of ["omit-acl", "omit-rest", "empty-acl", "empty-rest", "bad-index-acl", "bad-index-rest", "malformed-acl", "malformed-rest", "balanced-mismatch"]) {
  test("isolated Windows run rejects " + fault + " before reporting a full pass", t => {
    const { result, children, tap } = fixture(t, fault);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.equal(children.length, 2);
    assert.doesNotMatch(result.stdout, /todo=0 ok/);
    assert.match(result.stderr, /codex-run-guard:.*(?:Windows ACL|remaining Windows)/i);
    assert.equal(fs.existsSync(tap), false);
  });
}

for (const phase of ["cache", "rest"]) {
  test("isolated Windows run enforces the " + phase + " child exit and still runs the full selection", t => {
    const { result, children, tap } = fixture(t, "fail-" + phase);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(children.length, 2);
    assert.match(result.stderr, /codex-run-guard:.*exited with status 1/i);
    assert.equal(parseTap(fs.readFileSync(tap, "utf8")).summary.fail, 1);
    assert.doesNotMatch(result.stdout, /todo=0 ok/);
  });
}

for (const phase of ["acl", "rest"]) {
  test("a nonzero " + phase + " exit with healthy raw TAP cannot yield a green canonical report", t => {
    const { repo, result, children, tap, expected } = fixture(t, "bad-exit-" + phase);
    assert.equal(result.status, 17, result.stdout + result.stderr);
    assert.equal(children.length, 2);
    assert.match(result.stderr, /codex-run-guard:.*exited with status 17/i);
    for (const child of children) {
      const summary = phaseSummary(repo, child);
      assert.ok(summary.pass > 0);
      assert.equal(summary.fail, 0);
    }
    assert.equal(fs.existsSync(tap), false);
    const checked = spawnSync(process.execPath, [guard, "check", tap, "--platform", "win32", "--repo", repo, "--expected", expected], { encoding: "utf8" });
    assert.notEqual(checked.status, 0, checked.stdout + checked.stderr);
    assert.doesNotMatch(checked.stdout, /todo=0 ok/);
  });
}

test("Windows refuses a selection that omitted one mandatory isolated file", t => {
  for (const [label, file] of [["cache", ACL_CACHE], ["slots", ACL_SLOTS]]) {
    const { result, children } = fixture(t, "missing-required-" + label);
    assert.notEqual(result.status, 0);
    assert.equal(children.length, 0);
    assert.match(result.stderr, /Windows ACL tests missing from selection/);
    assert.ok(result.stderr.includes(file));
  }
});

test("Windows keeps the ordinary run and its C1 diagnostics for an empty selection", t => {
  const { result, children } = fixture(t, "no-selection");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(children.map(({ paths, serial }) => ({ paths, serial })), [
    { paths: ["codex/*.test.mts", "codex/hooks/*.test.mts"], serial: false },
  ]);
  assert.match(result.stdout, /^codex-run-guard: C1 pattern codex\/\*\.test\.mts selects no file$/m);
  assert.match(result.stdout, /^codex-run-guard: C1 pattern codex\/hooks\/\*\.test\.mts selects no file$/m);
});

test("Windows refuses a selection without remaining tests or with a duplicated file", t => {
  for (const fault of ["missing-required-rest", "duplicate-pattern"]) {
    const { result, children } = fixture(t, fault);
    assert.equal(result.status, 2, fault + ": " + result.stdout + result.stderr);
    assert.equal(children.length, 0, fault);
    assert.match(result.stderr, /codex-run-guard: Windows test selection must be nonduplicated and include remaining tests/, fault);
  }
});

test("the non-Windows host still selects its tests in one ordinary invocation", t => {
  const { repo, result, children, tap } = fixture(t, "", "linux");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(children.map(({ paths, serial }) => ({ paths, serial })), [
    { paths: ["codex/*.test.mts", "codex/hooks/*.test.mts"], serial: false },
  ]);
  assert.equal(phaseSummary(repo, children[0]).tests, 5);
  assert.equal(parseTap(fs.readFileSync(tap, "utf8")).summary.tests, 5);
});
