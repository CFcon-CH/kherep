import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { adapt, MapError, type JudgeMap } from "./local-ranker/judge-data.mts";
import * as harness from "./local-ranker/judge.mts";
import { fakeCache, inProcessWorkers, type CacheOptions } from "./local-ranker.fixture.mts";

type Candidate = { id: string; title: string; excerpt: string };
function fixture() {
  const queries = Array.from({ length: 20 }, (_, index) => ({
    id: String(index + 1), query: "synthetic query " + (index + 1), research: index < 5,
  }));
  const pools = Object.fromEntries(queries.map(({ id }) => [id, Array.from({ length: 5 }, (_, index) => ({
    id: id + String(index + 1), title: "synthetic page " + (index + 1), excerpt: "synthetic excerpt",
  }))]));
  const baseline = Object.fromEntries(queries.map(({ id }) => [id, { twg: pools[id]!.slice(0, 3).map((p): string | Candidate => p.id) }]));
  return { fixture: { queries }, pools, baseline };
}

const MAP: JudgeMap = {
  queries: "fixture:queries[]", id: "id", text: "query", research: "research",
  pool: "pools:{id}[]", pool_id: "id", pool_title: "title", pool_excerpt: "excerpt",
  twg: "baseline:{id}.twg[]", twg_id: "id", twg_title: "title", twg_excerpt: "excerpt",
};
function setup(t: TestContext, data = fixture(), map: unknown = MAP, cacheOptions: CacheOptions = {}) {
  const cache = fakeCache(cacheOptions);
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-judge-acceptance-"));
  t.after(cache.remove);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = Object.fromEntries(Object.entries(data).map(([alias, value]) => {
    const file = path.join(dir, alias + ".json");
    writeFileSync(file, JSON.stringify(value));
    return [alias, file];
  }));
  const args = { map: path.join(dir, "map.json"), files, work: path.join(dir, "work"), runner: "unused", backend: "win", repeat: 1 };
  writeFileSync(args.map, JSON.stringify(map));
  const argv = ["--map", args.map, "--runner", args.runner, "--work", args.work, "--repeat", String(args.repeat),
    ...Object.entries(files).flatMap(([alias, file]) => ["--file", alias + "=" + file])];
  const deps = { env: { KHEREP_LOCAL_RANKER_HOME: cache.home }, manifest: cache.manifest, platform: "win32", arch: "x64" };
  return { args, argv, cache, deps };
}

const incomplete: [string, (files: ReturnType<typeof fixture>) => void][] = [
  ["fewer than 20 queries", f => { f.fixture.queries.pop(); }],
  ["a duplicate query ID", f => { f.fixture.queries[1]!.id = f.fixture.queries[0]!.id; }],
  ["a duplicate query text", f => { f.fixture.queries[1]!.query = "  " + f.fixture.queries[0]!.query; }],
  ["a blank query text", f => { f.fixture.queries[1]!.query = "  "; }],
  ["only four research queries", f => { f.fixture.queries[0]!.research = false; }],
  ["a string where a research boolean is expected", f => { Object.assign(f.fixture.queries[5]!, { research: "false" }); }],
  ["an empty pool", f => { f.pools["1"] = []; }],
  ["a duplicate pool ID", f => { f.pools["1"]![1]!.id = f.pools["1"]![0]!.id; }],
  ["a missing pool ID", f => { f.pools["1"]![4]!.id = ""; }],
  ["a missing pool title", f => { f.pools["1"]![4]!.title = ""; }],
  ["fewer than three baseline hits", f => { f.baseline["1"]!.twg.pop(); }],
  ["a duplicate baseline hit", f => { f.baseline["1"]!.twg[1] = f.baseline["1"]!.twg[0]!; }],
  ["an unresolved baseline hit", f => { f.baseline["1"]!.twg[2] = "no-title"; }],
  ["different text for a shared hit", f => { f.baseline["1"]!.twg[0] = { ...f.pools["1"]![0]!, excerpt: "other text" }; }],
];
for (const [name, damage] of incomplete) {
  test("refuses " + name + " before ranker or judge access", async t => {
    const data = fixture();
    damage(data);
    const { args, deps } = setup(t, data, MAP, { approval: false });
    await assert.rejects(harness.judge(args, deps), MapError);
    assert.equal(existsSync(args.work), false);
  });
}

test("refuses malformed JSON maps before checking the ranker cache", async t => {
  const { args, deps } = setup(t, fixture(), { ...MAP, id: 17 }, { approval: false });
  await assert.rejects(harness.judge(args, deps), MapError);
});

test("rejects duplicate, empty or malformed CLI options", () => {
  const args = ["--map", "map", "--runner", "runner", "--work", "work", "--file", "fixture=fixture.json"];
  for (const invalid of [["--map", "other"], ["--file", "fixture=other.json"], ["--file", "extra="],
    ["--repeat", "1.5"], ["--repeat", "0"], ["--backend", "other"]]) {
    assert.throws(() => harness.parseArgs([...args, ...invalid]), /usage/);
  }
});

function withScorer(t: TestContext, options: Parameters<typeof setup>[3] = {}, failCpu = false, reorderCpu = false) {
  const run = setup(t, fixture(), MAP, options);
  const worker = inProcessWorkers(run.cache.manifest, async ({ device }) => ({
    score: async (query, passage) => {
      if (failCpu && device === "cpu" && query === "synthetic query 1") throw new Error("synthetic rank error");
      return reorderCpu && device === "cpu" && passage.includes("page 5") ? 10 : 1;
    },
    release: async () => {},
  }));
  t.after(worker.closeAll);
  return { ...run, worker, judgementDeps: { ...run.deps, worker, runJudge: async () => ({ verdict: true, model: "synthetic" }) } };
}

test("cannot pass by ranking on verified CPU only", async t => {
  const { args, judgementDeps } = withScorer(t, { devices: { devices: { cpu: { ok: true }, dml: { ok: false } } } });
  const result = await harness.judge(args, judgementDeps);
  assert.equal(result.device, "cpu");
  assert.equal(result.device_top5_diff_queries, null);
  assert.equal(result.pass_all, false);
});

test("an unverified CPU is ineligible for the secondary comparison", async t => {
  const { args, judgementDeps, worker } = withScorer(t, { devices: { devices: { dml: { ok: true }, cpu: { ok: false } } } });
  const result = await harness.judge(args, judgementDeps);
  assert.deepEqual(worker.launches, ["dml"]);
  assert.equal(result.device_top5_diff_queries, null);
  assert.equal(result.pass_all, false);
});

test("reports the secondary CPU's failed ranking and refuses acceptance", async t => {
  const { args, judgementDeps } = withScorer(t, {}, true);
  const result = await harness.judge(args, judgementDeps);
  assert.equal(result.ranker_errors, 0);
  assert.equal(result.cpu_ranker_errors, 1);
  assert.equal(result.device_top5_diff_queries, 1);
  assert.equal(result.pass_all, false);
});

test("a different top-five order fails despite identical candidate membership", async t => {
  const { args, judgementDeps } = withScorer(t, {}, false, true);
  const result = await harness.judge(args, judgementDeps);
  assert.equal(result.device_top5_diff_queries, 20);
  assert.equal(result.pass_all, false);
});

test("a single invalid blind judgment fails acceptance despite passing criteria", async t => {
  const { args, judgementDeps } = withScorer(t);
  const result = await harness.judge(args, { ...judgementDeps, runJudge: async (file) => ({
    verdict: /Query: synthetic query 1\nTitle: synthetic page 1\n/.test(readFileSync(file, "utf8")) ? null : true, model: "synthetic",
  }) });
  assert.equal(result.valid, false);
  assert.equal(result.judge_invalid, 1);
  assert.ok(Object.values(result.pass).every(Boolean));
  assert.equal(result.pass_all, false);
});

test("CLI returns a nonzero status for a failed acceptance and emits safe JSON", async t => {
  const { argv, judgementDeps } = withScorer(t);
  const output: string[] = [];
  const code = await harness.runJudgeCli(argv, line => output.push(line), {
    ...judgementDeps, runJudge: async () => ({ verdict: null, model: "" }),
  });
  assert.equal(code, 1);
  assert.equal(output.length, 1);
  assert.equal(JSON.parse(output[0]!).pass_all, false);
  assert.doesNotMatch(output[0]!, /synthetic query|synthetic page/);
});

test("refuses malformed UTF-8 before ranking even when replacement decoding would parse", async t => {
  const { args, deps } = setup(t, fixture(), MAP, { approval: false });
  const bytes = readFileSync(args.files.fixture!);
  const index = bytes.indexOf("synthetic query 1");
  assert.ok(index >= 0);
  writeFileSync(args.files.fixture!, Buffer.concat([bytes.subarray(0, index), Buffer.from([0xc3, 0x28]), bytes.subarray(index + 1)]));
  await assert.rejects(harness.judge(args, deps), TypeError);
  assert.equal(existsSync(args.work), false);
});

test("refuses a runner outside the source checkout's local-only entry point before ranking", async t => {
  const { args, deps } = setup(t);
  const other = path.join(path.dirname(args.map), "other-runner.mts");
  writeFileSync(other, "export {};");
  let starts = 0;
  await assert.rejects(harness.judge({ ...args, runner: other }, {
    ...deps, worker: { launch: async () => { starts++; throw Error("synthetic runner must not start"); } },
  }), { name: "JudgeRunnerMismatch" });
  assert.equal(starts, 0);
  assert.equal(existsSync(args.work), false);
});

for (const stopReported of [false, true]) {
  test("does not judge when worker release is " + (stopReported ? "reported but unproven" : "unacknowledged"), async t => {
    const { args, judgementDeps } = withScorer(t);
    let stops = 0;
    let judgements = 0;
    await assert.rejects(harness.judge(args, { ...judgementDeps,
      stopWorker: async () => { stops++; return stopReported; },
      runJudge: async () => { judgements++; return { verdict: true, model: "synthetic" }; },
    }), { name: "RankerStopUnconfirmed" });
    assert.equal(stops, 1);
    assert.equal(judgements, 0);
    assert.equal(existsSync(args.work), false);
  });
}

test("the bundled runner's nonlocal config is refused before the ranker starts", async t => {
  const { args, deps } = setup(t);
  const config = path.join(path.dirname(args.map), "runner-config.json");
  writeFileSync(config, JSON.stringify({
    schemaVersion: 2, backends: { mac: { engine: "synthetic", endpoint: "http://localhost:1/v1" } },
    profiles: { win: { backends: { mac: { transport: "ssh", sshHost: "fixture.invalid" } } }, mac: { backends: {} } },
  }));
  const runner = path.join(import.meta.dirname, "../local-inference/runner.mts");
  let starts = 0;
  await assert.rejects(harness.judge({ ...args, runner, backend: "mac" }, {
    ...deps, env: { ...deps.env, KHEREP_LOCAL_CONFIG: config },
    worker: { launch: async () => { starts++; throw Error("synthetic runner must not start"); } },
  }), { name: "JudgeRouteUnavailable" });
  assert.equal(starts, 0);
  assert.equal(existsSync(args.work), false);
});

test("the map distinguishes invalid path syntax from a mapped field that is not an array", () => {
  const data = fixture();
  for (const invalid of [null, [], { id: "id" }]) {
    assert.throws(() => adapt(data, invalid), /missing a required path/);
  }
  for (const map of [{ ...MAP, queries: "queries[]" }, { ...MAP, id: "fixture[old]" }]) {
    assert.throws(() => adapt(data, map), /invalid judge map path/);
  }
  assert.throws(() => adapt({ ...data, fixture: { queries: true } }, { ...MAP, queries: "fixture:queries" }),
    /fixture field is not an array/);
});

test("root arrays, numeric IDs and object baseline defaults adapt to the same page", () => {
  const data = fixture();
  const first = data.fixture.queries[0]!;
  const firstPage = data.pools["1"]![0]!;
  const map: Partial<JudgeMap> = { ...MAP, queries: "fixture:[]" };
  delete map.twg_id;
  delete map.twg_title;
  const files = { ...data, fixture: [{ ...first, id: 1 }, ...data.fixture.queries.slice(1)] };
  Object.assign(firstPage, { id: 11, excerpt: null });
  Object.assign(data.baseline["1"]!.twg, { 0: { id: 11, title: firstPage.title } });
  const [query] = adapt(files, map);
  assert.equal(query!.id, "1");
  assert.deepEqual(query!.pool[0], { id: "11", title: firstPage.title, excerpt: "" });
  assert.deepEqual(query!.twg[0], query!.pool[0]);
  Object.assign(firstPage, { id: 11.5 });
  assert.throws(() => adapt(files, map), /invalid ID/);
  Object.assign(firstPage, { id: 11, title: 42 });
  assert.throws(() => adapt(files, map), /fixture text must be a string/);
});

test("an excerpt-only baseline hit still has to match the pool text", () => {
  const data = fixture();
  const hit = data.pools["1"]![0]!;
  data.baseline["1"]!.twg[0] = { id: hit.id, title: "", excerpt: "different excerpt" };
  assert.throws(() => adapt(data, { ...MAP, twg_excerpt: "excerpt" }), /different text across arms/);
});

test("the bundled judge accepts a local route and then requires an approved ranker", async t => {
  const { args, argv, deps } = setup(t, fixture(), MAP, { approval: false });
  assert.equal(harness.parseArgs([...argv, "--backend", "mac"]).backend, "mac");
  const config = path.join(path.dirname(args.map), "runner-config.json");
  writeFileSync(config, JSON.stringify({
    schemaVersion: 2, backends: { mac: { engine: "synthetic", endpoint: "http://localhost:1/v1" } },
    profiles: { win: { backends: { mac: { transport: "local" } } }, mac: { backends: {} } },
  }));
  let starts = 0;
  await assert.rejects(harness.judge({ ...args, backend: "mac", runner: path.join(import.meta.dirname, "../local-inference/runner.mts") }, {
    ...deps, env: { ...deps.env, KHEREP_LOCAL_CONFIG: config },
    worker: { launch: async () => { starts++; throw Error("unexpected start"); } },
  }), { name: "RankerNotReady" });
  assert.equal(starts, 0);
  assert.equal(existsSync(args.work), false);
});

test("an approved cache cannot rank without any verified primary device", async t => {
  const { args, worker, judgementDeps } = withScorer(t, { devices: { devices: { dml: { ok: false }, cpu: { ok: false } } } });
  await assert.rejects(harness.judge(args, judgementDeps), { name: "RankerNotReady" });
  assert.deepEqual(worker.launches, []);
  assert.equal(existsSync(args.work), false);
});

test("a throwing stop cannot allow the first private judgment", async t => {
  const { args, judgementDeps } = withScorer(t);
  let stops = 0;
  let judgements = 0;
  await assert.rejects(harness.judge(args, {
    ...judgementDeps,
    stopWorker: async () => { stops++; throw Error("synthetic stop failure"); },
    runJudge: async () => { judgements++; return { verdict: true, model: "synthetic" }; },
  }), { name: "RankerStopUnconfirmed" });
  assert.equal(stops, 1);
  assert.equal(judgements, 0);
  assert.equal(existsSync(args.work), false);
});

test("CLI succeeds after comparing both devices through an already running synthetic worker", async t => {
  const { argv, cache, worker, judgementDeps } = withScorer(t);
  await worker.launch(cache.home, "dml");
  const output: string[] = [];
  const spawn = t.mock.method(childProcess, "spawn", () => {
    throw new Error("a synthetic warm-worker test attempted to launch a real ranker");
  });
  syncBuiltinESMExports();
  try {
    const code = await harness.runJudgeCli(argv, line => output.push(line), { ...judgementDeps, worker: undefined });
    assert.equal(spawn.mock.callCount(), 0, "the default ranker path must not start a process in this test");
    assert.equal(code, 0);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
    await worker.closeAll();
  }
  assert.equal(output.length, 1);
  const result = JSON.parse(output[0]!);
  assert.equal(result.pass_all, true);
  assert.equal(result.cpu_ranker_errors, 0);
  assert.equal(result.device_top5_diff_queries, 0);
  assert.deepEqual(worker.launches, ["dml"]);
  assert.doesNotMatch(output[0]!, /synthetic query|synthetic page/);
});

test("CLI only reports a generic error class for a nameless judgment rejection", async t => {
  const { argv, judgementDeps } = withScorer(t);
  const output: string[] = [];
  assert.equal(await harness.runJudgeCli(argv, line => output.push(line), {
    ...judgementDeps, runJudge: async () => { throw "synthetic rejected judgment text"; },
  }), 1);
  assert.deepEqual(output, ['{"error":"Error"}']);
});
