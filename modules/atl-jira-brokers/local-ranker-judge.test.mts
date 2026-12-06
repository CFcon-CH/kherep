// Tests for the local judge harness (issue #1028): shape output without values,
// the map adapter, the #1020 criteria, rank-before-judge, counts-only output
// and class-only errors. Synthetic files only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { shape } from "./local-ranker/fixture-shape.mts";
import { missingPath, readJudgment } from "./local-ranker/judge-artifact.mts";
import { adapt, criteria, MapError, score, type JudgeMap } from "./local-ranker/judge-data.mts";
import { judge, parseArgs, RUBRIC, runnerJudge } from "./local-ranker/judge.mts";
import { fakeCache, inProcessWorkers } from "./local-ranker.fixture.mts";

const SECRET = "synthetic secret query text";
const FILES = {
  fixture: { queries: [{ id: "q1", query: SECRET, research: true }, { id: "q2", query: "second synthetic query", research: false }] },
  pools: { q1: [{ id: "11", title: "relevant synthetic page", excerpt: "relevant body" }, { id: "12", title: "off topic page", excerpt: "" }],
    q2: [{ id: "21", title: "off topic second", excerpt: "" }, { id: "22", title: "relevant second", excerpt: "" }] },
  baseline: { q1: { twg: ["11", { id: "13", title: "relevant twg only page" }] }, q2: { twg: ["21"] } },
};
const MAP: JudgeMap = { queries: "fixture:queries[]", id: "id", text: "query", research: "research", pool: "pools:{id}[]", pool_id: "id",
  pool_title: "title", pool_excerpt: "excerpt", twg: "baseline:{id}.twg[]", twg_id: "id", twg_title: "title" };

function acceptanceFiles() {
  const added = Array.from({ length: 18 }, (_, index) => ({
    id: "extra-" + index, query: "extra synthetic query " + index, research: index < 4,
  }));
  const pool = Object.fromEntries(added.map(({ id }) => [id, [{ id: "a", title: "unrelated entry", excerpt: "" }]]));
  const baseline = Object.fromEntries(added.map(({ id }) => [id, { twg: [
    "a", { id: "b", title: "unrelated baseline entry" }, { id: "c", title: "another unrelated entry" },
  ] }]));
  return { fixture: { queries: [...FILES.fixture.queries, ...added] }, pools: { ...FILES.pools, ...pool }, baseline: {
    ...baseline,
    q1: { twg: [...FILES.baseline.q1.twg, "12"] },
    q2: { twg: [...FILES.baseline.q2.twg, { id: "24", title: "unrelated first" }, { id: "25", title: "unrelated second" }] },
  } };
}

test("fixture-shape prints paths, types and lengths, never a value, and masks keys that are data", () => {
  const wide = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`query_${i}`, [{ title: "x" }]]));
  const lines = shape({ files: FILES, titled: { "Ein Titel mit Leerzeichen": { n: 1 } }, wide }).join("\n");
  assert.doesNotMatch(lines, /synthetic|relevant|Ein Titel|query_\d/);
  assert.match(lines, /^\$\.files\.fixture\.queries\[\]\.query\tstring\tseen=2$/m);
  assert.match(lines, /^\$\.files\.fixture\.queries\tarray\tseen=1\tlength=2\.\.2$/m);
  assert.match(lines, /^\$\.titled\tmap\tseen=1\tkeys<=1$/m);
  assert.match(lines, /^\$\.wide\tmap\tseen=1\tkeys<=20$/m);
  assert.match(lines, /^\$\.wide\.<key>\[\]\.title\tstring\tseen=20$/m);
});

test("the map adapter reads queries, per-query pools and twg arms; twg ids borrow pool text", () => {
  const queries = adapt(FILES, MAP);
  assert.deepEqual(queries.map((q) => [q.id, q.research, q.pool.length, q.twg.map((c) => c.title)]), [
    ["q1", true, 2, ["relevant synthetic page", "relevant twg only page"]], ["q2", false, 2, ["off topic second"]]]);
  assert.throws(() => adapt(FILES, { ...MAP, pool: "nowhere:{id}[]" }), MapError);
  assert.throws(() => adapt(FILES, { ...MAP, pool: "pools:{id}.x[]" }), MapError);
});

test("the five #1020 criteria use the issue's thresholds", () => {
  const queries = adapt(FILES, MAP);
  const yes = new Set(["q1\n11", "q1\n13", "q2\n22"]);
  const on = (q: string, p: string) => yes.has(`${q}\n${p}`);
  const local = score(queries, (q) => (q.id === "q1" ? ["11", "12"] : ["22", "21"]), on);
  const twg = score(queries, (q) => q.twg.map((c) => c.id), on);
  const result = criteria(local, twg, 0, [800, 1200, 50_000]);
  assert.deepEqual([result.p3, result.p3_twg, result.research_p3, result.research_p3_twg, result.twg_hit_arm_miss_queries], [2, 2, 1, 2, 0]);
  assert.deepEqual(result.pass, { p3: true, research: true, twg_hit_arm_miss: true, zero_errors: true, latency: false });
});

test("judge ranks every query and releases the ranker before the first judgment; output is counts only", async (t) => {
  const cache = fakeCache();
  t.after(cache.remove);
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-judge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files: Record<string, string> = {};
  for (const [alias, value] of Object.entries(acceptanceFiles())) writeFileSync(files[alias] = path.join(dir, `${alias}.json`), JSON.stringify(value));
  writeFileSync(path.join(dir, "map.json"), JSON.stringify(MAP));
  const events: string[] = [];
  const result = await judge({ map: path.join(dir, "map.json"), files, runner: "unused", backend: "win", work: path.join(dir, "work"), repeat: 3 }, {
    env: { KHEREP_LOCAL_RANKER_HOME: cache.home }, manifest: cache.manifest, platform: "win32", arch: "x64",
    worker: { launch: inProcessWorkers(cache.manifest, async ({ device }) => {
      events.push(`load ${device}`);
      return { score: async (_q, passage) => (passage.includes("relevant") ? 2 : 0), release: async () => { events.push(`release ${device}`); } };
    }).launch },
    runJudge: async (input) => {
      events.push("judge");
      return { verdict: readFileSync(input, "utf8").includes("relevant"), model: "synthetic-judge" };
    },
  });
  assert.deepEqual(events.slice(0, 4), ["load dml", "release dml", "load cpu", "release cpu"]);
  assert.ok(events.slice(4).every((e) => e === "judge"));
  assert.doesNotMatch(JSON.stringify(result), /synthetic secret|relevant|off topic/);
  assert.equal(result.queries, 20);
  assert.equal(result.device, "dml");
  assert.equal(result.device_top5_diff_queries, 0);
  assert.equal(result.judge_invalid, 0);
  assert.equal(result.judge_model, "synthetic-judge");
  assert.deepEqual([result.p3, result.p3_twg, result.ranker_errors], [2, 2, 0]);
  assert.equal(result.pass_all, true);
  assert.equal(RUBRIC.length <= 2000 && !/synthetic/.test(RUBRIC), true, "the rubric carries no page text");
});

test("judge refuses a host that is not ready, and the CLI prints an error class only", async (t) => {
  const cache = fakeCache({ approval: false });
  t.after(cache.remove);
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-judge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "fixture.json"), `{"${SECRET}": [`);
  writeFileSync(path.join(dir, "map.json"), JSON.stringify(MAP));
  const cli = path.join(import.meta.dirname, "local-ranker", "judge.mts");
  const broken = spawnSync(process.execPath, [cli, "--map", path.join(dir, "map.json"), "--file", `fixture=${path.join(dir, "fixture.json")}`,
    "--runner", "r", "--work", path.join(dir, "w")], { encoding: "utf8" });
  assert.equal(broken.stdout.trim(), '{"error":"SyntaxError"}');
  assert.doesNotMatch(broken.stdout + broken.stderr, /synthetic secret/);
  assert.equal(spawnSync(process.execPath, [cli, "--bogus"], { encoding: "utf8" }).stdout.trim(), '{"error":"Error"}');
  assert.throws(() => parseArgs(["--map", "m"]), /usage/);
  for (const [alias, value] of Object.entries(acceptanceFiles())) writeFileSync(path.join(dir, alias + ".json"), JSON.stringify(value));
  await assert.rejects(judge({ map: path.join(dir, "map.json"), runner: "r", backend: "win", work: path.join(dir, "w"), repeat: 1,
    files: { fixture: path.join(dir, "fixture.json"), pools: path.join(dir, "pools.json"), baseline: path.join(dir, "baseline.json") } },
  { env: { KHEREP_LOCAL_RANKER_HOME: cache.home }, manifest: cache.manifest, platform: "win32", arch: "x64",
    runJudge: async () => ({ verdict: null, model: "" }) }), { name: "RankerNotReady" });
});

test("a query the ranker fails counts as a ranker error with an empty ranking; a GPU that is not verified ranks on CPU", async (t) => {
  const cache = fakeCache({ devices: { devices: { dml: { ok: false, reason: "no-ep" }, cpu: { ok: true } } } });
  t.after(cache.remove);
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-judge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files: Record<string, string> = {};
  for (const [alias, value] of Object.entries(acceptanceFiles())) writeFileSync(files[alias] = path.join(dir, `${alias}.json`), JSON.stringify(value));
  writeFileSync(path.join(dir, "map.json"), JSON.stringify(MAP));
  const loads: string[] = [];
  const result = await judge({ map: path.join(dir, "map.json"), files, runner: "unused", backend: "win", work: path.join(dir, "work"), repeat: 1 }, {
    env: { KHEREP_LOCAL_RANKER_HOME: cache.home }, manifest: cache.manifest, platform: "win32", arch: "x64",
    worker: { launch: inProcessWorkers(cache.manifest, async ({ device }) => {
      loads.push(device);
      return { score: async (_q, passage) => {
        if (passage === "off topic page") throw new Error("synthetic score failure");
        return passage.includes("relevant") ? 2 : 0;
      }, release: async () => {} };
    }).launch },
    runJudge: async (input) => ({ verdict: readFileSync(input, "utf8").includes("relevant"), model: "synthetic-judge" }),
  });
  assert.deepEqual(loads, ["cpu"]);
  assert.equal(result.device, "cpu");
  assert.equal(result.ranker_errors, 1);
  assert.equal(result.device_top5_diff_queries, null);
  assert.equal(result.pass.zero_errors, false);
  assert.equal(result.pass_all, false);
});

test("the runner judge reads the verdict from the runner's private artifact, never from its stdout", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-judge-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The backend argument picks the fake runner's behaviour.
  const runner = path.join(dir, "runner.mjs");
  writeFileSync(runner, `import { createHash } from "node:crypto";
import { linkSync, mkdirSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const at = (flag) => argv[argv.indexOf(flag) + 1];
const mode = at("--backend"), out = at("--output");
writeFileSync(out + ".argv", JSON.stringify(argv));
if (mode === "garbage") process.stdout.write("not json");
else {
  const artifact = mode === "different-path" ? out + ".other" : out;
  const content = mode === "malformed" ? "{" : mode === "oversized" ? "x".repeat(100_000)
    : JSON.stringify({ response: mode === "non-string-response" ? 1 : JSON.stringify({ on_topic: mode === "non-boolean-verdict" ? null : mode !== "off" }) });
  if (mode === "directory") mkdirSync(artifact);
  else if (mode === "hardlink") { writeFileSync(artifact + ".source", content); linkSync(artifact + ".source", artifact); }
  else writeFileSync(artifact, content);
  process.stdout.write(JSON.stringify({ private: true, transport: "local", schema_valid: mode === "string-schema" ? "false" : mode !== "invalid",
    artifact, artifact_sha256: mode === "wrong-digest" ? "bad" : createHash("sha256").update(content).digest("hex"), model: mode === "missing-model" ? undefined : "fake-judge" }));
  if (mode === "nonzero") process.exitCode = 1;
}\n`);
  const input = path.join(dir, "input.txt");
  writeFileSync(input, "Query: q\nTitle: t\nExcerpt: e\n");
  const run = (backend: string, script = runner) =>
    runnerJudge({ map: "m", files: {}, runner: script, backend, work: dir, repeat: 1 }, "schema.json")(input, path.join(dir, `${backend}.json`));
  assert.deepEqual(await run("on"), { verdict: true, model: "fake-judge" });
  const argv = JSON.parse(readFileSync(path.join(dir, "on.json.argv"), "utf8")) as string[];
  assert.ok(argv.includes("--private"));
  assert.ok(argv.includes("--local-only"));
  assert.deepEqual([argv[argv.indexOf("--task") + 1], argv[argv.indexOf("--input-file") + 1], argv[argv.indexOf("--json-schema") + 1]],
    [RUBRIC, input, "schema.json"]);
  assert.deepEqual(await run("off"), { verdict: false, model: "fake-judge" });
  assert.deepEqual(await run("missing-model"), { verdict: true, model: "" });
  for (const mode of ["non-string-response", "non-boolean-verdict"]) {
    assert.deepEqual(await run(mode), { verdict: null, model: "fake-judge" });
  }
  assert.deepEqual(await run("invalid"), { verdict: null, model: "fake-judge" }, "a schema-invalid answer is no verdict");
  assert.deepEqual(await run("garbage"), { verdict: null, model: "" });
  for (const mode of ["different-path", "malformed", "oversized", "wrong-digest", "directory", "hardlink", "nonzero", "string-schema"]) {
    assert.equal((await run(mode)).verdict, null, mode);
  }
  const stale = path.join(dir, "stale.json");
  writeFileSync(stale, JSON.stringify({ response: '{"on_topic":true}' }));
  assert.equal((await run("stale")).verdict, null);
  assert.equal(readFileSync(stale, "utf8"), JSON.stringify({ response: '{"on_topic":true}' }));
  assert.deepEqual(await run("on", path.join(dir, "absent.mjs")), { verdict: null, model: "" });
});

test("a non-ENOENT output inspection error is propagated", (t) => {
  const output = path.join(tmpdir(), "synthetic-judge-output.json");
  const denied = Object.assign(new Error("synthetic output inspection"), { code: "EACCES" });
  const original = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", (file: Parameters<typeof fs.lstatSync>[0]) => {
    if (file === output) throw denied;
    return original(file);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => missingPath(output), (error) => error === denied); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("judgment rejects an opened file whose observed size changed and a short read", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-judge-read-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(fs.realpathSync(dir), "judgment.json");
  const body = JSON.stringify({ response: '{"on_topic":true}' });
  writeFileSync(file, body);
  const originalStat = fs.fstatSync;
  const originalRead = fs.readSync;
  const expected = fs.lstatSync(file);
  const receipt = Buffer.from(JSON.stringify({
    artifact: file, artifact_sha256: createHash("sha256").update(body).digest("hex"),
    private: true, transport: "local", schema_valid: true,
  }));
  const matchesArtifact = (fd: number) => {
    const stat = originalStat(fd);
    return stat.dev === expected.dev && stat.ino === expected.ino;
  };
  const changed = t.mock.method(fs, "fstatSync", (fd: number) => {
    const stat = originalStat(fd);
    return matchesArtifact(fd) ? Object.assign(stat, { size: stat.size + 1 }) : stat;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => readJudgment(receipt, file), /changed before read/); }
  finally { changed.mock.restore(); syncBuiltinESMExports(); }
  const short = t.mock.method(fs, "readSync", (fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
    originalRead(fd, buffer, offset, matchesArtifact(fd) ? length - 2 : length, position));
  syncBuiltinESMExports();
  try { assert.throws(() => readJudgment(receipt, file), /changed during read/); }
  finally { short.mock.restore(); syncBuiltinESMExports(); }
});

test("a platform without O_NOFOLLOW still verifies a regular judgment artifact", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-judge-no-nofollow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(fs.realpathSync(dir), "judgment.json");
  writeFileSync(file, JSON.stringify({ response: '{"on_topic":true}' }));
  const moduleUrl = pathToFileURL(path.join(import.meta.dirname, "local-ranker", "judge-artifact.mts")).href;
  // Node uses separate module caches for the parent and this synthetic capability probe.
  const program = `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { mock } from "node:test";

const [moduleUrl, artifact] = process.argv.slice(1);
const { O_NOFOLLOW: ignoredCapability, ...constants } = fs.constants;
assert.equal(Object.hasOwn(constants, "O_NOFOLLOW"), false);
const { closeSync, fstatSync, lstatSync, readSync, realpathSync } = fs;
const opened = [];
const withoutNoFollow = mock.module("node:fs", {
  namedExports: {
    constants, closeSync, fstatSync, lstatSync, readSync, realpathSync,
    openSync(file, flags) {
      opened.push([file, flags]);
      return fs.openSync(file, flags);
    },
  },
});
try {
  const { readJudgment } = await import(moduleUrl);
  const receipt = {
    artifact, artifact_sha256: createHash("sha256").update(fs.readFileSync(artifact)).digest("hex"),
    private: true, transport: "local", schema_valid: true, model: "fixture-model",
  };
  assert.deepEqual(readJudgment(Buffer.from(JSON.stringify(receipt)), artifact), { verdict: true, model: "fixture-model" });
  assert.deepEqual(opened, [[artifact, fs.constants.O_RDONLY]]);
  receipt.artifact_sha256 = "wrong digest";
  assert.deepEqual(readJudgment(Buffer.from(JSON.stringify(receipt)), artifact), { verdict: null, model: "fixture-model" });
  assert.deepEqual(opened, [[artifact, fs.constants.O_RDONLY], [artifact, fs.constants.O_RDONLY]]);
} finally {
  withoutNoFollow.restore();
}
process.stdout.write("read-only fallback verified\\n");\n`;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [
    "--experimental-test-module-mocks", "--input-type=module", "--eval", program, moduleUrl, file,
  ], { encoding: "utf8", env, timeout: 15_000, windowsHide: true });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, "the synthetic capability probe must complete");
  assert.equal(run.stdout.trim(), "read-only fallback verified");
});
