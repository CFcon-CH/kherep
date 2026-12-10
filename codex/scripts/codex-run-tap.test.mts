// The TAP reader of the Codex run guard (issue #550), against the fixtures in
// fixtures/codex-run-guard/. Every malformed input must throw, never parse to
// "no skips".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { combineTapReports, formatSkips, observedSkips, parseTap, reconcile, unescapeTap, type TapSummary } from "./codex-run-tap.mts";

const fixtures = path.join(import.meta.dirname, "fixtures", "codex-run-guard");
const read = (name: string) => fs.readFileSync(path.join(fixtures, name), "utf8");
const parse = (name: string) => parseTap(read(name));
const NO_SUMMARY = /^Error: malformed TAP: no summary block at end of file$/;

test("the baseline parses to its summary and every record, nested ones included", () => {
  const parsed = parse("baseline.tap");
  assert.deepEqual(parsed.summary, { tests: 5, suites: 0, pass: 2, fail: 0, cancelled: 0, skipped: 3, todo: 0 });
  assert.deepEqual(parsed.records.map((record) => [record.name, record.depth, record.directive, record.reason, record.type]), [
    ["one passes", 0, null, null, "test"],
    ["alpha posix only", 0, "SKIP", null, "test"],
    ["beta needs pwsh", 0, "SKIP", "pwsh is not on PATH", "test"],
    ["inner posix only", 1, "SKIP", null, "test"],
    ["group", 0, null, null, "test"],
  ]);
});

test("names and reasons are unescaped in one pass", () => {
  assert.deepEqual(observedSkips(parse("escaped.tap")), [
    { name: "a # b \\ c", reason: "d # e" },
    { name: "plain \\", reason: null },
  ]);
  assert.equal(unescapeTap("x \\\\\\# y \\n"), "x \\# y \\n");
});

test("CRLF line endings parse exactly like LF", () => {
  // Generated here: .gitattributes normalises committed fixtures to LF.
  const lf = read("baseline.tap");
  assert.deepEqual(parseTap(lf.replace(/\n/g, "\r\n")), parseTap(lf));
});

test("echoed test output before the summary cannot stand in for it", () => {
  assert.equal(parse("echo-before-summary.tap").summary.tests, 5);
});

test("the zero-selection run has a summary and no record", () => {
  const parsed = parse("tests-0.tap");
  assert.equal(parsed.summary.tests, 0);
  assert.deepEqual(parsed.records, []);
});

test("a file without a complete final summary block is malformed", () => {
  assert.throws(() => parseTap(""), NO_SUMMARY);
  assert.throws(() => parse("truncated.tap"), NO_SUMMARY);
  assert.throws(() => parse("summary-missing-key.tap"), NO_SUMMARY);
  assert.throws(() => parseTap(`${read("baseline.tap")}# trailing comment\n`), NO_SUMMARY);
});

test("a record without a type line is malformed, not uncounted", () => {
  assert.throws(() => parse("type-missing.tap"), /^Error: malformed TAP: record without type: one passes$/);
  const unterminated = "TAP version 13\nok 1 - open\n  ---\n  type: 'test'\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n";
  assert.throws(() => parseTap(unterminated), /^Error: malformed TAP: record without type: open$/);
});

test("suite records keep their type, so the guard can refuse a suite-level skip", () => {
  const suite = parse("suite-skip.tap").records.filter((record) => record.type === "suite");
  assert.deepEqual(suite.map((record) => [record.name, record.directive, record.reason]), [["posix suite", "SKIP", "posix only"]]);
  assert.equal(observedSkips(parse("suite-skip.tap")).length, 3);
});

test("todo records carry the TODO directive", () => {
  const todo = parse("todo.tap").records.filter((record) => record.directive === "TODO");
  assert.deepEqual(todo.map((record) => record.name), ["parked for later"]);
});

test("formatSkips round-trips to the fixture expectation", () => {
  const expected = JSON.parse(read("expected.json")) as { skips: { win32: unknown[] } };
  assert.deepEqual(JSON.parse(formatSkips(observedSkips(parse("baseline.tap")))), expected.skips.win32);
});

// The fixtures whose summary contradicts their records on purpose, with the lines
// reconcile owes them, and the ones that do not parse at all.
const CONTRADICTED: Record<string, string[]> = {
  "pass-inflated.tap": ["2 passing records but # pass 999"],
  "tests-deflated.tap": ["7 test records but # tests 6"],
  "suites-miscounted.tap": ["0 suite records but # suites 1"],
  "not-ok-hidden.tap": ["1 passing records but # pass 2", "1 failing records but # fail 0 + # cancelled 0"],
  "plan-miscounted.tap": ["4 top-level records but 1..5"],
};
const MALFORMED = ["summary-missing-key.tap", "truncated.tap", "type-missing.tap"];

test("every fixture summary reconciles with its records unless it contradicts them on purpose (issue #578)", () => {
  const names = fs.readdirSync(fixtures).filter((name) => name.endsWith(".tap"));
  for (const name of [...Object.keys(CONTRADICTED), ...MALFORMED]) assert.ok(names.includes(name), name);
  for (const name of names) {
    if (MALFORMED.includes(name)) assert.throws(() => parse(name), /^Error: malformed TAP: /, name);
    else assert.deepEqual(reconcile(parse(name)), CONTRADICTED[name] ?? [], name);
  }
});

test("Node counts suites only as suites, and the directive decides the bucket even on not ok (issue #578)", () => {
  // Real `node --test --test-reporter=tap` output (26.10.0), location and stack lines removed.
  const mixed = parse("suites-mixed.tap");
  assert.deepEqual([mixed.plan, mixed.summary], [7, { tests: 8, suites: 5, pass: 3, fail: 0, cancelled: 0, skipped: 2, todo: 3 }]);
  const edges = parse("directive-edges.tap");
  assert.deepEqual([edges.plan, edges.summary], [6, { tests: 5, suites: 2, pass: 0, fail: 0, cancelled: 0, skipped: 4, todo: 1 }]);
  assert.deepEqual(edges.records.filter((record) => !record.ok).map((record) => [record.name, record.directive]),
    [["skip then throw", "SKIP"], ["todo then throw", "TODO"]]);
});

// One phase report as the isolated Windows run reads it: records, the final
// plan and the summary block, each part replaceable for one malformed case.
const passing = (index: number, name = "phase test " + index, yaml: string[] = []) =>
  [`ok ${index} - ${name}`, "  ---", "  type: 'test'", ...yaml, "  ..."];
function phaseReport(records: string[], plan: number, summary: Partial<TapSummary> = {}, duration = "1"): string {
  const counts: TapSummary = { tests: plan, suites: 0, pass: plan, fail: 0, cancelled: 0, skipped: 0, todo: 0, ...summary };
  return ["TAP version 13", ...records, "1.." + plan, ...Object.entries(counts).map(([key, value]) => `# ${key} ${value}`),
    "# duration_ms " + duration, ""].join("\n");
}

test("combined phase reports reject each malformed phase by name", (t) => {
  const acl = (text: string) => ({ name: "acl", status: 0, text });
  const rest = { name: "rest", status: 0, text: phaseReport([...passing(1), ...passing(2)], 2) };
  const valid = acl(phaseReport(passing(1), 1));
  assert.deepEqual(parseTap(combineTapReports([valid, rest])).summary, { tests: 3, suites: 0, pass: 3, fail: 0, cancelled: 0, skipped: 0, todo: 0 });

  assert.throws(() => combineTapReports([valid]), /^Error: malformed TAP: expected both phase reports$/);
  assert.throws(() => combineTapReports([acl(""), rest]), /^Error: acl TAP: malformed TAP: missing TAP header$/);
  assert.throws(() => combineTapReports([acl(phaseReport(passing(1, "parked # SKIP"), 1, { pass: 0 })), rest]),
    /^Error: acl TAP: malformed TAP: C4 skip summaries differ$/);
  // Echoed test output at column 0 inside the YAML block is no record, but it is numbered.
  assert.throws(() => combineTapReports([acl(phaseReport(passing(1, "one", ["ok 2 - echoed"]), 1)), rest]),
    /^Error: acl TAP: malformed TAP: top-level numbering differs$/);
  assert.throws(() => combineTapReports([acl(phaseReport(passing(1), 1, {}, "9".repeat(400))), rest]),
    /^Error: acl TAP: malformed TAP: duration exceeds finite range$/);
  const unreadable = { split() { throw "synthetic non-Error"; } } as unknown as string;
  assert.throws(() => combineTapReports([acl(unreadable), rest]), /^Error: acl TAP: synthetic non-Error$/);

  // Only the combined total of 3 tests is reported as unsafe; no single phase count is.
  const isSafeInteger = Number.isSafeInteger;
  const unsafe = t.mock.method(Number, "isSafeInteger", (value: unknown) => value === 3 ? false : isSafeInteger(value));
  assert.throws(() => combineTapReports([valid, rest]), /^Error: rest TAP: malformed TAP: summary count exceeds safe range$/);
  unsafe.mock.restore();
});
