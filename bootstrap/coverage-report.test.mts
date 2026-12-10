import { producers } from "./coverage-artifacts.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, cpSync, realpathSync, existsSync, symlinkSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { normalizeLcovPaths, relocateV8Report, validateLcov } from "./coverage-paths.mts";

const cli = resolve("bootstrap/coverage-report.mts");
const TYPE_WARNING = /^\(node:\d+\) ExperimentalWarning: Type Stripping is an experimental feature and might change at any time\r?\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n/gm;
const sha = "a".repeat(40);
function run(args: string[], cwd = process.cwd()) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}
function identity() { return ["--run-id", "123", "--attempt", "2", "--checkout-sha", sha]; }
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kherep-coverage-")));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/typed.mts"), "export function typed(value: number): number {\n  if (value > 0) {\n    return value + 1;\n  }\n  return 0;\n}\nconsole.log(typed(2));\n");
  writeFileSync(join(root, "src/zero.mts"), "export const untouched: number = 42;\n");
  writeFileSync(join(root, "src/child.mts"), "const child: number = 42;\nconsole.log(child);\n");
  const worker = join(root, "modules/control-plane/worker/src");
  mkdirSync(join(worker, "first"), { recursive: true }); mkdirSync(join(worker, "second"));
  for (const d of ["first", "second"]) writeFileSync(join(worker, d, "same.mts"), "export const n: number = 1;\n");
  return root;
}
function artifacts(root: string) {
  const sentinel = join(root, "src/sentinel.mts"), captured = join(root, "sentinel-raw");
  writeFileSync(sentinel, "export function sentinel() { return 1; }\n");
  const executed = spawnSync(process.execPath, [sentinel], { cwd: root, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: captured } });
  assert.equal(executed.status, 0, executed.stderr);
  const scripts = readdirSync(captured).flatMap(name => JSON.parse(readFileSync(join(captured, name), "utf8")).result);
  const retained = scripts.find((value: { url: string }) => value.url === pathToFileURL(sentinel).href); assert(retained);
  const input = join(root, "inputs"); mkdirSync(input);
  for (const producer of producers) {
    const dir = join(input, `coverage-${producer}-123-2`); mkdirSync(dir);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ producer, runId: "123", attempt: "2", checkoutSha: sha, testOutcome: "success", sourceRootUrl: pathToFileURL(root + "/").href }));
    if (producer === "worker") {
      writeFileSync(join(dir, "lcov.info"), "SF:src/first/same.mts\nDA:1,1\nLF:1\nLH:1\nend_of_record\nSF:src/second/same.mts\nDA:1,0\nLF:1\nLH:0\nend_of_record\n");
    } else { mkdirSync(join(dir, "raw")); writeFileSync(join(dir, "raw/report.json"), JSON.stringify({ result: [retained] })); }
  }
  return input;
}

test("coverage manifest rejects missing and zero-byte producer data", () => {
  const root = fixture();
  try {
    for (const name of ["missing", "zero-byte"]) {
      const artifact = join(root, name); mkdirSync(join(artifact, "raw"), { recursive: true });
      if (name === "zero-byte") writeFileSync(join(artifact, "raw/report.json"), "");
      const result = run(["manifest", "--producer", "unit", "--artifact", artifact, ...identity(), "--test-outcome", "success"]);
      assert.notEqual(result.status, 0, name); assert.match(result.stderr, /coverage:/);
      console.log(`negative ${name}: exit ${result.status}, ${result.stderr.trim()}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});


function runWorkerManifest(root: string, artifact: string, input: string) {
  return run(["manifest", "--producer", "worker", "--artifact", artifact, "--input", input,
    "--root", root, ...identity(), "--test-outcome", "success"]);
}

for (const placement of ["separate input", "in-place input"] as const) {
  test("Worker manifest preserves the LCOV bytes with " + placement, () => {
    const root = fixture();
    try {
      const artifact = join(root, "artifact");
      mkdirSync(artifact);
      const output = join(artifact, "lcov.info");
      const input = placement === "in-place input" ? output : join(root, "lcov.info");
      const lcov = "SF:src/first/same.mts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n";
      writeFileSync(input, lcov);
      const earlier = new Date("2020-01-02T03:04:05Z");
      utimesSync(input, earlier, earlier);
      const before = statSync(input).mtimeMs;

      const result = runWorkerManifest(root, artifact, input);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), "coverage: manifest worker success");
      assert.equal(readFileSync(output, "utf8"), lcov);
      assert.equal(statSync(input).mtimeMs, before);
      assert.deepEqual(JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8")), {
        producer: "worker", runId: "123", attempt: "2", checkoutSha: sha,
        testOutcome: "success", sourceRootUrl: pathToFileURL(root + "/").href,
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("Worker manifest rejects a zero-byte LCOV before writing either file", () => {
  const root = fixture();
  try {
    const artifact = join(root, "artifact"), input = join(root, "lcov.info");
    writeFileSync(input, "");
    const result = runWorkerManifest(root, artifact, input);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /coverage: .*empty/);
    assert.deepEqual(readdirSync(artifact), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("coverage assembly rejects malformed, wrong checkoutSha, wrong attempt and duplicate producer", () => {
  for (const name of ["malformed", "wrong checkoutSha", "wrong attempt", "duplicate producer"]) {
    const root = fixture();
    try {
      const input = artifacts(root); const file = join(input, "coverage-unit-123-2/manifest.json");
      if (name === "malformed") writeFileSync(file, "{");
      if (name === "wrong checkoutSha") { const m = JSON.parse(readFileSync(file, "utf8")); m.checkoutSha = "b".repeat(40); writeFileSync(file, JSON.stringify(m)); }
      if (name === "wrong attempt") { const m = JSON.parse(readFileSync(file, "utf8")); m.attempt = "1"; writeFileSync(file, JSON.stringify(m)); }
      if (name === "duplicate producer") cpSync(join(input, "coverage-unit-123-2"), join(input, "duplicate"), { recursive: true });
      const result = run(["assemble", "--artifacts", input, "--output", join(root, "coverage"), "--root", root, ...identity()]);
      assert.notEqual(result.status, 0, name); assert.match(result.stderr, /coverage:/);
      console.log(`negative ${name}: exit ${result.status}, ${result.stderr.trim()}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("coverage rejects traversal and retains same basename in different worker folders", () => {
  const root = fixture();
  try {
    assert.throws(() => normalizeLcovPaths("SF:../../outside.mts\nDA:1,1\nend_of_record\n", root, join(root, "modules/control-plane/worker")), /traversal|outside/);
    assert.throws(() => relocateV8Report({ result: [{ url: pathToFileURL(root).href + "/../outside.mts", functions: [] }] }, pathToFileURL(root + "/").href, root), /traversal/);
    console.log("negative path traversal: rejected LCOV and V8 traversal");
    const input = artifacts(root);
    const normalized = normalizeLcovPaths(readFileSync(join(input, "coverage-worker-123-2/lcov.info"), "utf8"), root, join(root, "modules/control-plane/worker"));
    assert.match(normalized, /SF:modules\/control-plane\/worker\/src\/first\/same.mts/);
    assert.match(normalized, /SF:modules\/control-plane\/worker\/src\/second\/same.mts/);
    assert.equal(validateLcov(normalized, root).files, 2);
    console.log("same basename: two distinct repository-relative worker SF records");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("coverage normalizes Windows producer separators and rejects traversal", () => {
  const root = fixture();
  try {
    for (const source of ["..\\..\\outside.mts", "src\\..\\..\\outside.mts"]) {
      assert.throws(() => normalizeLcovPaths(`SF:${source}\nDA:1,1\nend_of_record\n`, root), /traversal|outside/);
    }
    const input = "SF:src\\typed.mts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n";
    if (process.platform === "win32") {
      const normalized = normalizeLcovPaths(input, root);
      assert.match(normalized, /^SF:src\/typed\.mts\n/);
      assert.deepEqual(validateLcov(normalized, root), { files: 1, lines: 1, hit: 1 });
    } else assert.throws(() => normalizeLcovPaths(input, root), /traversal/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("real type-stripped V8 union maps typed lines, unexecuted branch and spawned child", { skip: existsSync(resolve("node_modules/c8/bin/c8.js")) ? false : "c8 dependency unavailable in this dependency-free compatibility job" }, () => {
  const root = fixture();
  try {
    const input = artifacts(root); const raw = join(input, "coverage-unit-windows-codex-123-2/raw");
    const main = join(root, "runner.mts");
    writeFileSync(main, `import './src/typed.mts';\nimport { spawnSync } from 'node:child_process';\nconst child = spawnSync(process.execPath, ['src/child.mts'], { stdio: 'inherit' });\nif (child.status !== 0) process.exit(1);\n`);
    const execution = spawnSync(process.execPath, [main], { cwd: root, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: raw } });
    assert.equal(execution.status, 0, execution.stderr);
    // Actual fixture V8 reports and nested Node maps, rewritten to foreign producer URLs.
    const originalReports = readdirSync(raw).map(name => [name, readFileSync(join(raw, name), "utf8")] as const);
    for (const [producer, sourceRootUrl] of [["unit-windows-codex", "file:///D:/a/repo/"], ["unit-macos", "file:///Users/runner/repo/"]]) {
      const directory = join(input, "coverage-" + producer + "-123-2");
      const manifestFile = join(directory, "manifest.json"), manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
      manifest.sourceRootUrl = sourceRootUrl; writeFileSync(manifestFile, JSON.stringify(manifest));
      for (const [name, content] of originalReports) writeFileSync(join(directory, "raw", name), content.replaceAll(pathToFileURL(root + "/").href, sourceRootUrl));
    }
    const output = join(root, "coverage");
    const result = run(["assemble", "--artifacts", input, "--output", output, "--root", root, ...identity()]);
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(readFileSync(join(output, "summary.json"), "utf8"));
    assert.equal(summary.producers.length, 15);
    const codex = summary.producers.find((p: { producer: string }) => p.producer === "unit-windows-codex");
    assert.equal(codex.name, "coverage-unit-windows-codex-123-2");
    assert.equal(codex.attempt, "2");
    assert(codex.retained > 0);
    const finalManifest = JSON.parse(readFileSync(join(output, "manifest.json"), "utf8"));
    assert.equal(finalManifest.producers.length, 15);
    assert.deepEqual(finalManifest.producers.find((p: { producer: string }) => p.producer === "unit-windows-codex"), {
      producer: "unit-windows-codex", runId: "123", attempt: "2", checkoutSha: sha,
      testOutcome: "success", sourceRootUrl: "file:///D:/a/repo/",
    });
    for (const producer of producers.filter(p => p !== "worker")) assert(summary.producers.find((p: { producer: string; retained: number }) => p.producer === producer).retained > 0);
    assert.equal(summary.producers.find((p: { producer: string }) => p.producer === "worker").retained, 0);
    const lcov = readFileSync(join(output, "node/lcov.info"), "utf8");
    const typed = lcov.split("end_of_record").find(s => s.includes("SF:src/typed.mts"))!;
    const child = lcov.split("end_of_record").find(s => s.includes("SF:src/child.mts"))!;
    assert.match(typed, /DA:3,2(?:\n|$)/); assert.match(typed, /DA:5,0/);
    assert.match(child, /DA:1,2(?:\n|$)/);
    const zero = lcov.split("end_of_record").find(s => s.includes("SF:src/zero.mts"))!;
    assert.match(zero, /DA:1,0/);
    assert.match(typed, /BRDA:\d+,[^,]+,[^,]+,0/);
    const verification = run(["verify", "--output", output, "--root", root, ...identity()]);
    assert.equal(verification.status, 0, verification.stderr);
    const reverse = join(root, "reverse-inputs"); mkdirSync(reverse);
    for (const producer of [...producers].reverse()) cpSync(join(input, "coverage-" + producer + "-123-2"), join(reverse, "coverage-" + producer + "-123-2"), { recursive: true });
    const reverseOutput = join(root, "reverse-output");
    const reversed = run(["assemble", "--artifacts", reverse, "--output", reverseOutput, "--root", root, ...identity()]);
    assert.equal(reversed.status, 0, reversed.stderr);
    for (const name of ["manifest.json", "summary.json"]) assert.deepEqual(readFileSync(join(output, name)), readFileSync(join(reverseOutput, name)));
    console.log("typed mapping: typed.mts line 3 hit; line 5 zero; spawned child.mts line 1 hit; assemble/verify exit 0");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("coverage rejects malformed function records and source line overflow", () => {
  const root = fixture();
  try {
    for (const record of ["FN:garbage", "FNDA:garbage", "FN:999,overflow", "DA:999,1"]) {
      assert.throws(() => validateLcov(`SF:src/typed.mts\nDA:3,1\n${record}\nend_of_record\n`, root), /LCOV/);
      console.log(`negative malformed LCOV: rejected ${record}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("coverage assembly rejects malformed raw JSON and failed tests", () => {
  for (const name of ["malformed raw", "failed test"]) {
    const root = fixture();
    try {
      const input = artifacts(root);
      if (name === "malformed raw") writeFileSync(join(input, "coverage-unit-123-2/raw/report.json"), "{");
      else { const path = join(input, "coverage-unit-123-2/manifest.json"); const m = JSON.parse(readFileSync(path, "utf8")); m.testOutcome = "failure"; writeFileSync(path, JSON.stringify(m)); }
      const result = run(["assemble", "--artifacts", input, "--output", join(root, "coverage"), "--root", root, ...identity()]);
      assert.notEqual(result.status, 0); assert.match(result.stderr, /coverage:/);
      console.log(`negative ${name}: exit ${result.status}, ${result.stderr.trim()}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("coverage rejects phantom EOF lines and same-file aliases", (t) => {
  const root = fixture();
  try {
    const source = "modules/control-plane/worker/src/first/same.mts";
    for (const record of ["DA:2,1", "FN:2,overflow", "BRDA:2,0,0,1"]) {
      assert.throws(() => validateLcov(`SF:${source}\nDA:1,1\n${record}\nend_of_record\n`, root), /LCOV/);
      console.log(`negative EOF overflow: rejected ${record}`);
    }
    const first = `SF:${source}\nDA:1,1\nend_of_record\n`;
    assert.throws(() => validateLcov(first + `SF:./${source}\nDA:1,1\nend_of_record\n`, root), /LCOV/);
    try { symlinkSync(join(root, source), join(root, "src/alias.mts")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("symlink creation unavailable");
      throw error;
    }
    assert.throws(() => validateLcov(first + "SF:src/alias.mts\nDA:1,1\nend_of_record\n", root), /LCOV/);
    console.log("negative same-file aliases: rejected dot-relative and internal symlink aliases");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("coverage rejects inconsistent function and branch totals", () => {
  const root = fixture();
  try {
    for (const records of ["FNF:0\nFNH:9", "BRF:0\nBRH:9", "FN:1,f\nFNDA:1,f\nFNF:2\nFNH:1", "BRDA:1,0,0,1\nBRF:1\nBRH:0"]) {
      assert.throws(() => validateLcov(`SF:src/typed.mts\nDA:3,1\n${records}\nend_of_record\n`, root), /LCOV/);
      console.log(`negative inconsistent totals: rejected ${records.replaceAll("\n", " ")}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function scannerFixture(root: string) {
  const input = artifacts(root); const output = join(root, "coverage");
  mkdirSync(join(output, "node"), { recursive: true }); mkdirSync(join(output, "worker"));
  writeFileSync(join(output, "manifest.json"), JSON.stringify({ runId: "123", attempt: "2", checkoutSha: sha, producers: producers.map(p => JSON.parse(readFileSync(join(input, `coverage-${p}-123-2`, "manifest.json"), "utf8"))) }));
  writeFileSync(join(output, "node/lcov.info"), "SF:src/typed.mts\nDA:3,1\nend_of_record\n");
  writeFileSync(join(output, "worker/lcov.info"), normalizeLcovPaths(readFileSync(join(input, "coverage-worker-123-2/lcov.info"), "utf8"), root, join(root, "modules/control-plane/worker")));
  return { output, nodeLcov: join(output, "node/lcov.info"), workerLcov: join(output, "worker/lcov.info") };
}

for (const family of ["Node", "Worker"] as const) {
  test("refuses a valid report from the wrong source family in the " + family + " output", () => {
    const root = fixture();
    try {
      const { output, nodeLcov, workerLcov } = scannerFixture(root);
      const [file, other] = family === "Node" ? [nodeLcov, workerLcov] : [workerLcov, nodeLcov];
      writeFileSync(file, readFileSync(other));
      const result = run(["verify", "--output", output, "--root", root, ...identity()]);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stderr.replace(TYPE_WARNING, "").trim(), "coverage: LCOV source ownership mismatch");
      assert.doesNotMatch(result.stdout, /coverage: verified checkout/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("scanner verification rejects identity mismatch and absent or empty reports", () => {
  const root = fixture();
  try {
    const { output, workerLcov } = scannerFixture(root);
    const later = run(["verify", "--output", output, "--root", root, ...identity(), "--consumer-attempt", "10", "--artifact-name", "sonar-coverage-123-2"]);
    assert.equal(later.status, 0, later.stderr);
    for (const extra of [["--consumer-attempt", "1"], ["--consumer-attempt", "02"], ["--artifact-name", "sonar-coverage-123-3"]]) assert.notEqual(run(["verify", "--output", output, "--root", root, ...identity(), ...extra]).status, 0);
    for (const [key, value] of [["--checkout-sha", "b".repeat(40)], ["--attempt", "3"], ["--run-id", "999"]]) {
      const args = identity(); args[args.indexOf(key) + 1] = value;
      const result = run(["verify", "--output", output, "--root", root, ...args]);
      assert.notEqual(result.status, 0); assert.match(result.stderr, /mismatch/);
      console.log(`negative scanner ${key}: exit ${result.status}, ${result.stderr.trim()}`);
    }
    for (const name of ["zero-byte", "missing"]) {
      if (name === "zero-byte") writeFileSync(join(output, "worker/lcov.info"), ""); else rmSync(join(output, "worker/lcov.info"));
      const result = run(["verify", "--output", output, "--root", root, ...identity()]);
      assert.notEqual(result.status, 0); console.log(`negative scanner ${name}: exit ${result.status}, ${result.stderr.trim()}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const producer of ["probe", "unit-windows-project-rules-install", "unit-windows-codex"]) {
  for (const mode of ["empty", "external", "reserved"]) test("assembly refuses " + mode + "-only retained data for " + producer, () => {
    const root = fixture();
    try {
      const input = artifacts(root), raw = join(input, "coverage-" + producer + "-123-2/raw/report.json");
      const script = JSON.parse(readFileSync(raw, "utf8")).result[0];
      const result = mode === "empty" ? [] : [{ ...script, url: mode === "external" ? pathToFileURL(join(root, "..", "external.mts")).href : script.url + "?node-test-mock=1" }];
      writeFileSync(raw, JSON.stringify({ result }));
      const output = join(root, "new-output"), assembled = run(["assemble", "--artifacts", input, "--output", output, "--root", root, ...identity()]);
      assert.notEqual(assembled.status, 0, mode + " " + producer);
      assert.match(assembled.stderr, new RegExp("no retained V8 scripts for producer: " + producer));
      assert.equal(existsSync(output), false, "failed assembly must not create accepted output");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

const c8Gate = { skip: existsSync(resolve("node_modules/c8/bin/c8.js")) ? false : "c8 dependency unavailable in this dependency-free compatibility job" };
test("assembly refuses a producer whose source root differs from --source-root", () => {
  const root = fixture();
  try {
    const input = artifacts(root), file = join(input, "coverage-worker-123-2/manifest.json");
    const m = JSON.parse(readFileSync(file, "utf8")); m.sourceRootUrl = "file:///D:/a/elsewhere/"; writeFileSync(file, JSON.stringify(m));
    const output = join(root, "coverage"), result = run(["assemble", "--artifacts", input, "--output", output, "--root", root, "--source-root", root, ...identity()]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /coverage: per-producer source root mismatch: worker/);
    assert.equal(existsSync(output), false, "refused assembly must not create output");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("assembly accepts a matching --source-root", c8Gate, () => {
  const root = fixture();
  try {
    const input = artifacts(root), output = join(root, "coverage");
    const result = run(["assemble", "--artifacts", input, "--output", output, "--root", root, "--source-root", root, ...identity()]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(join(output, "summary.json"), "utf8")).producers.length, 15);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("verify refuses a malformed final manifest", () => {
  const root = fixture();
  try {
    const output = join(root, "coverage"); mkdirSync(output);
    for (const value of [null, 7, [], { runId: "123", attempt: "2", checkoutSha: sha }, { runId: "123", attempt: "2", checkoutSha: sha, producers: {} }]) {
      writeFileSync(join(output, "manifest.json"), JSON.stringify(value));
      const result = run(["verify", "--output", output, "--root", root, ...identity()]);
      assert.equal(result.status, 1, JSON.stringify(value)); assert.match(result.stderr, /coverage: malformed final manifest/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("LCOV function records may repeat a function name", () => {
  const root = fixture();
  try {
    assert.deepEqual(validateLcov("SF:src/typed.mts\nDA:3,1\nFN:1,f\nFN:2,f\nFNDA:1,f\nFNDA:0,f\nFNF:2\nFNH:1\nend_of_record\n", root), { files: 1, lines: 1, hit: 1 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("LCOV requires complete records with distinct relative source names", () => {
  const root = fixture();
  try {
    const record = "SF:src/typed.mts\nDA:3,1\nend_of_record\n";
    const absolute = join(root, "src/typed.mts").replaceAll("\\", "/");
    const cases = [
      ["blank report", " \n", /empty LCOV report/],
      ["unterminated final record", record + "SF:src/zero.mts\nDA:1,0\n", /unterminated LCOV record/],
      ["missing source", "DA:3,1\nend_of_record\n", /malformed LCOV source/],
      ["multiple sources in one record", "SF:src/zero.mts\n" + record, /malformed LCOV source/],
      ["repeated source record", record + record, /absolute or duplicate LCOV source/],
      ["absolute source", `SF:${absolute}\nDA:3,1\nend_of_record\n`, /absolute or duplicate LCOV source/],
    ] as const;
    for (const [name, lcov, error] of cases) {
      assert.throws(() => validateLcov(lcov, root), error, name);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("LCOV rejects malformed fields, unsafe counts, and repeated data records", () => {
  const root = fixture();
  try {
    const unsafeCount = Number.MAX_SAFE_INTEGER + 1;
    const cases = [
      ["DA:2,-1", /malformed LCOV DA/],
      [`DA:2,${unsafeCount}`, /LCOV line outside source or duplicate/],
      ["DA:0,1", /LCOV line outside source or duplicate/],
      ["DA:3,2", /LCOV line outside source or duplicate/],
      ["BRDA:3,0,0", /malformed LCOV branch/],
      ["BRDA:0,0,0,1", /malformed LCOV branch/],
      ["BRDA:3,0,0,1\nBRDA:3,0,0,2", /duplicate or malformed LCOV branch/],
      [`BRDA:3,0,0,${unsafeCount}`, /duplicate or malformed LCOV branch/],
      ["FN:0,typed", /malformed LCOV function/],
      ["FN:3,2,typed", /malformed LCOV function/],
      ["FN:1,999,typed", /malformed LCOV function/],
      [`FNDA:${unsafeCount},typed`, /malformed LCOV function hits/],
      ["LF:1.5", /malformed LCOV totals/],
      ["LF:1\nLF:1", /LCOV totals mismatch/],
      ["BOGUS:1", /unknown LCOV record/],
    ] as const;
    for (const [fields, error] of cases) {
      assert.throws(() => validateLcov(`SF:src/typed.mts\nDA:3,1\n${fields}\nend_of_record\n`, root), error, fields);
    }
    writeFileSync(join(root, "src/empty.mts"), "");
    assert.throws(() => validateLcov("SF:src/empty.mts\nDA:1,1\nend_of_record\n", root), /LCOV line outside source or duplicate/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("LCOV requires line data, matching function identities, and actual line hits", () => {
  const root = fixture();
  try {
    const cases = [
      ["end_of_record\n", /LCOV has no actual hit data/],
      ["SF:src/typed.mts\nLF:0\nLH:0\nend_of_record\n", /LCOV source has no line records/],
      ["SF:src/typed.mts\nDA:3,1\nFN:1,6,typed\nFNDA:1,renamed\nend_of_record\n", /LCOV function records mismatch/],
      ["SF:src/typed.mts\nDA:3,0\nFN:1,6,typed\nFNDA:1,typed\nBRDA:3,0,0,1\nend_of_record\n", /LCOV has no actual hit data/],
    ] as const;
    for (const [lcov, error] of cases) {
      assert.throws(() => validateLcov(lcov, root), error, lcov);
    }

    const valid = [
      "SF:src/typed.mts", "DA:3,1", "DA:5,0", "LF:2", "LH:1",
      "FN:1,6,typed", "FNDA:1,typed", "FNF:1", "FNH:1",
      "BRDA:3,0,0,1", "BRDA:3,0,1,0", "BRDA:3,0,2,-", "BRF:3", "BRH:1", "end_of_record",
      "SF:src/zero.mts", "DA:1,0", "LF:1", "LH:0", "end_of_record",
    ].join("\n");
    assert.deepEqual(validateLcov(valid, root), { files: 2, lines: 3, hit: 1 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
