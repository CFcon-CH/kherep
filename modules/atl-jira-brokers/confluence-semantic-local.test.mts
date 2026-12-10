// Tests for the `local` backend (issue #1028) with fake model files and a fake
// scorer: selection, the unchanged pool, the deterministic order, the trace
// grammar, and one test per fail-closed reason. Synthetic text only.
import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { LOCAL_RANKING, rankingBackend } from "../../codex/hooks/kb-recall-evidence.mts";
import { ScorerError } from "./confluence-local-scorer.mts";
import type { RecallRankingCache } from "./confluence-semantic-pool.mts";
import { semanticSearch } from "./confluence-semantic.mts";
import { GPU_REQUIRED, LOCAL_TRACE, localProposals, type LocalDeps } from "./confluence-semantic-local.mts";
import { fakeCache, fakeScorer, inProcessWorkers, type CacheOptions } from "./local-ranker.fixture.mts";
import { PAGES, recordingSession } from "./semantic-model.fixture.mts";

const QUERY = "credential nightly job rotation";
const TITLE = (id: string) => PAGES.byId.get(id)!.title;
const GB = 1024 ** 3;
const MAC = { platform: "darwin", arch: "arm64" };
const RECALL = { KHEREP_SEMANTIC_CONTEXT: "recall" };
const benchEntry = (worst_ms: unknown, rss_mb: unknown) => ({ hash_ms: 1, load_ms: 1, model_ms: 1, worst_ms, rss_mb });

function setup(cache: CacheOptions = {}, over: { env?: NodeJS.ProcessEnv; platform?: string; arch?: string; table?: Record<string, number>;
  failLoad?: NonNullable<Parameters<typeof fakeScorer>[1]>["failLoad"]; freemem?: number; now?: () => number; start?: number; alive?: boolean } = {}) {
  const box = fakeCache(cache);
  const scorer = fakeScorer(over.table, { failLoad: over.failLoad });
  const workers = inProcessWorkers(box.manifest, scorer.create);
  const session = recordingSession();
  const traces: string[] = [];
  const deps: LocalDeps = {
    env: { KHEREP_SEMANTIC_BACKEND: "local", ...over.env }, platform: over.platform ?? "win32", now: over.now, trace: (line) => traces.push(line),
    pool: { session: session.session, spaceKey: "KB", spaceId: "10", pages: PAGES },
    localRanker: { manifest: box.manifest, home: box.home, arch: over.arch ?? "x64", worker: { launch: workers.launch },
      freemem: () => (over.freemem ?? 16) * GB, start: over.start ?? Date.now(), lock: { alive: () => over.alive ?? true } },
  };
  const remove = async () => { await workers.closeAll(); box.remove(); };
  return { box, scorer, workers, session, traces, deps, remove, search: (query = QUERY) => localProposals(query, 3, deps) };
}

test("KHEREP_SEMANTIC_BACKEND=local is selected by the dispatcher and answers as backend local", async (t) => {
  const s = setup({}, { table: { [TITLE("3")]: 4.2, [TITLE("2")]: 1.5 } });
  t.after(s.remove);
  const result = await semanticSearch(QUERY, 3, { ...s.deps, runtime: "claude-code" });
  assert.equal(result.backend, "local");
  assert.equal(result.error, undefined);
  assert.deepEqual(result.items?.map((item) => item.id), ["3", "2"]);
});

test("the pool is the model backend's pool: one CQL request, unchanged", async (t) => {
  const s = setup();
  t.after(s.remove);
  await s.search();
  assert.equal(s.session.specs.length, 1);
  assert.match(s.session.specs[0]!.path, /^\/wiki\/rest\/api\/search\?cql=.+&limit=25&excerpt=indexed$/);
  assert.deepEqual(s.scorer.scored.map((x) => x.passage).sort(), [TITLE("2"), TITLE("3")].sort());
});

test("order: score on the 0.01 grid, then pool position; equal grid values are a tie", async (t) => {
  const s = setup({}, { table: { [TITLE("2")]: 1.004, [TITLE("3")]: 0.996 } });
  t.after(s.remove);
  const first = await s.search();
  const poolOrder = s.scorer.scored.map((x) => x.passage);
  assert.deepEqual(first.titles, poolOrder, "both round to 1.00, so the pool position decides");
  const flipped = setup({}, { table: { [TITLE("2")]: 0.996, [TITLE("3")]: 1.004 } });
  t.after(flipped.remove);
  assert.deepEqual((await flipped.search()).titles, poolOrder, "the third decimal never reorders");
  const clear = setup({}, { table: { [poolOrder[1]!]: 1.02, [poolOrder[0]!]: 1.0 } });
  t.after(clear.remove);
  assert.deepEqual((await clear.search()).titles, [poolOrder[1], poolOrder[0]]);
});

test("the trace line matches the strict grammar the Codex hook holds, also for an empty pool", async (t) => {
  const s = setup();
  t.after(s.remove);
  await s.search();
  await s.search("zebra quantum");
  assert.equal(s.traces.length, 2);
  for (const line of s.traces) {
    assert.match(line, LOCAL_TRACE);
    assert.match(line, LOCAL_RANKING);
    assert.equal(rankingBackend(line), "local");
  }
  assert.match(s.traces[0]!, /\tmodel=bge-reranker-v2-m3\tmodel_sha256=[0-9a-f]{12}\tengine=ort-1\.31\.1\tdevice=dml\tfallback=none\tworker=started\tcandidates=2\t/);
  assert.match(s.traces[1]!, /\tworker=none\tcandidates=0\tpool_ms=\d+\tload_ms=0\tmodel_ms=0$/);
  assert.equal(LOCAL_TRACE.source, LOCAL_RANKING.source, "broker and Codex hook hold one grammar");
});

function bench(s: ReturnType<typeof setup>, devices: unknown) {
  s.box.write("bench.json", { schema: 1, manifest: s.box.id, devices });
}

function verdicts(s: ReturnType<typeof setup>, devices: unknown) {
  s.box.write("devices.json", { schema: 1, manifest: s.box.id, reference: "ok", tokens: "ok", devices });
}

const macSearches = [
  { name: "CoreML at the pin gate", coreml: benchEntry(10000, 5288), free: 8, device: "coreml", fallback: "none" },
  { name: "CoreML just above the pin gate", coreml: benchEntry(10001, 5288), free: 8, device: "cpu", fallback: "bench-slow" },
  { name: "measured slow CoreML", coreml: benchEntry(70670, 5288), free: 8, device: "cpu", fallback: "bench-slow" },
  { name: "no CoreML benchmark", coreml: undefined, free: 8, device: "cpu", fallback: "bench-unavailable" },
  { name: "a null CoreML benchmark", coreml: null, free: 8, device: "cpu", fallback: "bench-unavailable" },
  { name: "a string CoreML runtime", coreml: benchEntry("3", 5288), free: 8, device: "cpu", fallback: "bench-unavailable" },
  { name: "a zero CoreML runtime", coreml: benchEntry(0, 5288), free: 8, device: "cpu", fallback: "bench-unavailable" },
  { name: "an unsafe CoreML runtime", coreml: benchEntry(2 ** 53, 5288), free: 8, device: "cpu", fallback: "bench-unavailable" },
  { name: "a zero CoreML RSS", coreml: benchEntry(10000, 0), free: 8, device: "cpu", fallback: "bench-unavailable" },
  { name: "insufficient RAM for otherwise eligible CoreML", coreml: benchEntry(10000, 5288), free: 2, device: "cpu", fallback: "memory" },
];

for (const { name, coreml, free, device, fallback } of macSearches) {
  test("explicit Mac search selects the verified device for " + name, async (t) => {
    const s = setup({}, { ...MAC, freemem: free });
    t.after(s.remove);
    bench(s, { coreml, cpu: benchEntry(10_001, 1666) });
    const result = await s.search();
    assert.equal(result.error, undefined);
    assert.deepEqual(result.items?.map((item) => item.id).sort(), ["2", "3"]);
    assert.equal(s.session.specs.length, 1);
    assert.deepEqual(s.workers.launches, [device]);
    assert.deepEqual(s.scorer.scored.map((item) => item.device), [device, device]);
    const line = s.traces[0]!;
    assert.match(line, new RegExp(`\\tdevice=${device}\\tfallback=${fallback}\\tworker=started\\tcandidates=2\\t`));
    assert.match(line, LOCAL_TRACE);
    assert.equal(rankingBackend(line), "local");
  });
}

test("forced CPU uses its own benchmark RSS and keeps the forced trace reason", async (t) => {
  const s = setup({}, { ...MAC, freemem: 2, env: { KHEREP_LOCAL_DEVICE: "cpu" } });
  t.after(s.remove);
  bench(s, { cpu: benchEntry(10_001, 1666) });
  assert.equal((await s.search()).error, undefined);
  assert.deepEqual(s.workers.launches, ["cpu"]);
  assert.match(s.traces[0]!, /\tdevice=cpu\tfallback=forced\t/);
});

const cpuFailures: [string, unknown, RegExp][] = [
  ["missing", undefined, /no (?:valid )?bench record for cpu/],
  ["string RSS", benchEntry(8161, "1"), /no valid bench record for cpu/],
  ["zero RSS", benchEntry(8161, 0), /no valid bench record for cpu/],
  ["negative RSS", benchEntry(8161, -1), /no valid bench record for cpu/],
  ["fractional RSS", benchEntry(8161, 0.5), /no valid bench record for cpu/],
  ["unsafe RSS", benchEntry(8161, 2 ** 53), /no valid bench record for cpu/],
  ["RSS exceeds free memory", benchEntry(8161, 4096), /not enough free memory.*need 4\.0 GB, free 2\.0 GB/],
];
for (const [name, cpu, reason] of cpuFailures) {
  test("declined GPU leaves manual search unavailable with CPU " + name, async (t) => {
    const s = setup({}, { ...MAC, freemem: 2 });
    t.after(s.remove);
    bench(s, { coreml: benchEntry(10_001, 1666), cpu });
    assert.match((await s.search()).error ?? "", reason);
    assert.equal(s.session.specs.length, 0);
    assert.deepEqual(s.workers.launches, []);
    assert.deepEqual(s.traces, []);
  });
}

test("null benchmark map fails closed", async (t) => {
  const s = setup();
  t.after(s.remove);
  bench(s, null);
  assert.match((await s.search()).error ?? "", /bench record for cpu/);
  assert.equal(s.session.specs.length, 0);
  assert.deepEqual(s.workers.launches, []);
});

test("null verify map fails closed", async (t) => {
  const s = setup();
  t.after(s.remove);
  verdicts(s, null);
  assert.match((await s.search()).error ?? "", /no device of the local ranker passed verify/);
  assert.equal(s.session.specs.length, 0);
  assert.deepEqual(s.workers.launches, []);
});

test("CPU fallback needs a true verify verdict", async (t) => {
  const s = setup({}, { ...MAC });
  t.after(s.remove);
  bench(s, { coreml: benchEntry(70670, 5288), cpu: benchEntry(8161, 1666) });
  verdicts(s, { coreml: { ok: true }, cpu: { ok: "true" } });
  assert.match((await s.search()).error ?? "", /CPU device.*did not pass verify/);
  assert.equal(s.session.specs.length, 0);
  assert.deepEqual(s.workers.launches, []);
});

test("malformed GPU verify fields cannot select GPU or enter the ranking trace", async (t) => {
  const s = setup({}, { ...MAC });
  t.after(s.remove);
  verdicts(s, { coreml: { ok: "true", reason: "other\tnot-a-field" }, cpu: { ok: true } });
  assert.equal((await s.search()).error, undefined);
  assert.deepEqual(s.workers.launches, ["cpu"]);
  assert.match(s.traces[0]!, /\tdevice=cpu\tfallback=probe\t/);
  assert.match(s.traces[0]!, LOCAL_TRACE);
});

const recallFailures = [
  { name: "exceeds the pin gate even with time available", coreml: benchEntry(10_001, 1666), elapsed: 0 },
  { name: "lacks a benchmark", coreml: undefined, elapsed: 0 },
  { name: "has invalid RSS proof", coreml: benchEntry(10000, 0), elapsed: 0 },
  { name: "is slower than the actual remaining deadline", coreml: benchEntry(10000, 1666), elapsed: 2001 },
  { name: "is slower than the configured recall deadline", coreml: benchEntry(10000, 1666), elapsed: 0, timeout: "9000" },
  { name: "needs more RAM than is free", coreml: benchEntry(10000, 5288), elapsed: 0 },
];
for (const { name, coreml, elapsed, timeout } of recallFailures) {
  test("recall refuses before querying when CoreML " + name, async (t) => {
    const start = Date.now();
    const s = setup({}, { ...MAC, freemem: 2, start, now: () => start + elapsed,
      env: { ...RECALL, KHEREP_LOCAL_TIMEOUT_MS: timeout } });
    t.after(s.remove);
    bench(s, { coreml, cpu: benchEntry(8161, 1666) });
    assert.equal((await s.search()).error, `semantic search did not run: ${GPU_REQUIRED}`);
    assert.equal(s.session.specs.length, 0);
    assert.deepEqual(s.workers.launches, []);
    assert.deepEqual(s.traces, []);
  });
}

test("recall skips the worker when gathering the pool exhausts the benchmark allowance", async (t) => {
  const start = Date.now();
  let clock = start;
  const s = setup({}, { ...MAC, start, now: () => clock, env: RECALL });
  t.after(s.remove);
  bench(s, { coreml: benchEntry(10000, 1666) });
  const request = s.session.session.request;
  s.session.session.request = async (spec) => {
    clock = start + 2001;
    return request(spec);
  };
  assert.equal((await s.search()).error, `semantic search did not run: ${GPU_REQUIRED}`);
  assert.equal(s.session.specs.length, 1);
  assert.deepEqual(s.workers.launches, []);
  assert.deepEqual(s.traces, []);
});

test("recall skips startup when acquiring the worker lock consumes its benchmark allowance", async (t) => {
  const start = Date.now();
  let clock = start;
  const s = setup({}, { ...MAC, start, now: () => clock, env: RECALL });
  t.after(s.remove);
  bench(s, { coreml: benchEntry(10000, 1666) });
  s.deps.localRanker!.lock!.now = () => (clock = start + 2001);
  assert.equal((await s.search()).error, `semantic search did not run: ${GPU_REQUIRED}`);
  assert.equal(s.session.specs.length, 1);
  assert.deepEqual(s.workers.launches, []);
  assert.deepEqual(s.traces, []);
});

test("explicit search can use CPU if free RAM drops under the GPU startup lock", async (t) => {
  const s = setup({}, MAC);
  t.after(s.remove);
  bench(s, { coreml: benchEntry(10000, 5288), cpu: benchEntry(8161, 1666) });
  let reads = 0;
  s.deps.localRanker!.freemem = () => (reads++ === 0 ? 8 : 2) * GB;
  const result = await s.search();
  assert.equal(result.error, undefined);
  assert.deepEqual(result.items?.map((item) => item.id).sort(), ["2", "3"]);
  assert.equal(s.session.specs.length, 1);
  assert.deepEqual(s.workers.launches, ["cpu"]);
  assert.deepEqual(s.scorer.scored.map((item) => item.device), ["cpu", "cpu"]);
  assert.match(s.traces[0]!, /\tdevice=cpu\tfallback=memory\tworker=started\tcandidates=2\t/);
});

test("explicit search fails closed when memory drops again under the CPU startup lock", async (t) => {
  const s = setup({}, MAC);
  t.after(s.remove);
  bench(s, { coreml: benchEntry(10000, 5288), cpu: benchEntry(8161, 1666) });
  const readings = [8, 2, 2, 1];
  s.deps.localRanker!.freemem = () => (readings.shift() ?? 1) * GB;
  assert.match((await s.search()).error ?? "", /not enough free memory.*need 1\.6 GB, free 1\.0 GB/);
  assert.equal(s.session.specs.length, 1);
  assert.deepEqual(s.workers.launches, []);
  assert.deepEqual(s.scorer.scored, []);
  assert.deepEqual(s.traces, []);
});

test("recall rechecks current RAM under the worker startup lock", async (t) => {
  const s = setup({}, { ...MAC, env: RECALL });
  t.after(s.remove);
  let reads = 0;
  s.deps.localRanker!.freemem = () => (reads++ === 0 ? 8 : 2) * GB;
  assert.match((await s.search()).error ?? "", /not enough free memory|needs a GPU within the recall budget/);
  assert.equal(s.session.specs.length, 1);
  assert.deepEqual(s.workers.launches, []);
  assert.deepEqual(s.traces, []);
});

const reasons: [string, CacheOptions, Parameters<typeof setup>[1], RegExp][] = [
  ["no approval", { approval: false }, {}, /not approved on this host; run node modules\/atl-jira-brokers\/local-ranker\/cli\.mts approve/],
  ["approval for another pin", { approval: "other" }, {}, /not the pinned one; run approve again/],
  ["not verified", { devices: false }, {}, /not verified on this host/],
  ["reference scores not committed", { devices: { reference: "missing" } }, {}, /no committed reference scores yet/],
  ["token-id parity failed", { devices: { tokens: "fail" } }, {}, /token-id parity probe/],
  ["no bench record", { bench: false }, {}, /no bench record on this host/],
  ["runtime not the pinned version", { runtimeVersion: "1.30.0" }, {}, /runtime is missing or not the pinned version/],
  ["missing model file", { skipFile: "model.onnx_data" }, {}, /file model\.onnx_data is missing or does not match its pin/],
  ["no runtime build", {}, { platform: "darwin", arch: "x64" }, /no build for darwin\/x64/],
  ["both devices short on memory", {}, { freemem: 2 }, /not enough free memory for the local ranker \(need 3\.9 GB, free 2\.0 GB\)/],
  ["CPU-only host in recall", {}, { platform: "linux", env: { KHEREP_SEMANTIC_CONTEXT: "recall" } }, new RegExp(GPU_REQUIRED)],
  ["GPU failed its probe, recall", { devices: { devices: { dml: { ok: false, reason: "probe" }, cpu: { ok: true } } } },
    { env: { KHEREP_SEMANTIC_CONTEXT: "recall" } }, new RegExp(GPU_REQUIRED)],
  ["no device passed", { devices: { devices: { dml: { ok: false, reason: "probe" }, cpu: { ok: false, reason: "probe" } } } }, {}, /no device of the local ranker passed verify/],
  ["unknown device override", {}, { env: { KHEREP_LOCAL_DEVICE: "gpu" } }, /KHEREP_LOCAL_DEVICE "gpu" is not one of auto, cpu/],
];

for (const [name, cache, over, reason] of reasons) {
  test(`fails closed: ${name}, before any request and without loading a model`, async (t) => {
    const s = setup(cache, over);
    t.after(s.remove);
    const result = await s.search();
    assert.deepEqual([result.titles, result.items], [[], []]);
    assert.match(result.error ?? "", /^semantic search did not run: /);
    assert.match(result.error ?? "", reason);
    assert.equal(s.session.specs.length, 0, "no CQL request");
    assert.deepEqual(s.scorer.loads, []);
    assert.deepEqual(s.traces, []);
  });
}

test("fails closed: a model file with the pinned size but other bytes, found by the full hash at load", async (t) => {
  const s = setup();
  t.after(s.remove);
  writeFileSync(path.join(s.box.models, "model.onnx"), "FAKE GRAPH");
  const result = await s.search();
  assert.equal(result.error, "semantic search did not run: the local ranker file model.onnx is missing or does not match its pin");
  assert.deepEqual(s.scorer.loads, []);
});

test("a GPU that fails its probe falls back to CPU in an explicit search, and says so", async (t) => {
  const s = setup({ devices: { devices: { dml: { ok: false, reason: "probe" }, cpu: { ok: true } } } });
  t.after(s.remove);
  assert.equal((await s.search()).error, undefined);
  assert.deepEqual(s.scorer.loads, ["cpu"]);
  assert.match(s.traces[0]!, /\tdevice=cpu\tfallback=probe\t/);
});

test("Linux runs CPU (no-ep); KHEREP_LOCAL_DEVICE=cpu forces CPU (forced)", async (t) => {
  const linux = setup({}, { platform: "linux" });
  t.after(linux.remove);
  await linux.search();
  assert.match(linux.traces[0]!, /\tdevice=cpu\tfallback=no-ep\t/);
  const forced = setup({}, { env: { KHEREP_LOCAL_DEVICE: "cpu" } });
  t.after(forced.remove);
  await forced.search();
  assert.match(forced.traces[0]!, /\tdevice=cpu\tfallback=forced\t/);
});

test("a GPU that cannot start reranks the whole query on CPU in a search, and fails closed in recall", async (t) => {
  const failLoad = { dml: new ScorerError("ep-init", "the local ranker could not start dml: x") };
  const search = setup({}, { failLoad });
  t.after(search.remove);
  assert.equal((await search.search()).error, undefined);
  assert.deepEqual(search.scorer.loads, ["dml", "cpu"]);
  assert.ok(search.scorer.scored.every((x) => x.device === "cpu"), "never two devices within one ranking");
  assert.match(search.traces[0]!, /\tdevice=cpu\tfallback=ep-init\t/);
  const recall = setup({}, { failLoad, env: { KHEREP_SEMANTIC_CONTEXT: "recall" } });
  t.after(recall.remove);
  assert.equal((await recall.search()).error, `semantic search did not run: ${GPU_REQUIRED}`);
  assert.deepEqual(recall.scorer.loads, ["dml"]);
});

test("a wrong model never falls back: unexpected inputs fail closed", async (t) => {
  const s = setup({}, { failLoad: { dml: new ScorerError("inputs", "the local model does not have the expected inputs") } });
  t.after(s.remove);
  assert.equal((await s.search()).error, "semantic search did not run: the local model does not have the expected inputs");
  assert.deepEqual(s.scorer.loads, ["dml"]);
});

test("the deadline counts from process start and is checked between candidates", async (t) => {
  let clock = 0;
  const s = setup({}, { start: 0, now: () => (clock += 1000), env: { KHEREP_LOCAL_TIMEOUT_MS: "9000" } });
  t.after(s.remove);
  const result = await s.search();
  assert.match(result.error ?? "", /^semantic search did not run: the local ranker exceeded 9 s (before the model loaded|while the worker started|before ranking|after \d of 2 candidates)$/);
  const late = setup({}, { start: Date.now() - 20_000, env: { KHEREP_SEMANTIC_CONTEXT: "recall" } });
  t.after(late.remove);
  assert.equal((await late.search()).error, "semantic search did not run: the local ranker exceeded 12 s before the model loaded");
  assert.deepEqual(late.scorer.loads, []);
});

test("a held lock of a live process makes the second caller fail closed as busy; a dead owner's lock is taken over", async (t) => {
  const busy = setup({}, { start: Date.now() - 89_900 });
  t.after(busy.remove);
  busy.box.write("ranker.lock", JSON.stringify({ pid: 999_999, at: Date.now() }));
  assert.equal((await busy.search()).error, "semantic search did not run: the local ranker is busy");
  const stale = setup({}, { alive: false });
  t.after(stale.remove);
  stale.box.write("ranker.lock", JSON.stringify({ pid: 999_999, at: Date.now() }));
  assert.equal((await stale.search()).error, undefined);
});

for (const reason of ["no-ep", "ep-init", "oom"] as const) {
  test("explicit search reports the recognized GPU verify failure " + reason, async (t) => {
    const s = setup({ devices: { devices: { dml: { ok: false, reason }, cpu: { ok: true } } } });
    t.after(s.remove);
    assert.equal((await s.search()).error, undefined);
    assert.deepEqual(s.workers.launches, ["cpu"]);
    assert.match(s.traces[0]!, new RegExp("\\tdevice=cpu\\tfallback=" + reason + "\\t"));
  });
}

test("recall reuses an eligible worker and refuses to rank after its free memory drops", async (t) => {
  const start = Date.now();
  const s = setup({}, { env: RECALL, start, now: () => start });
  t.after(s.remove);
  assert.equal((await s.search()).error, undefined);
  assert.equal((await s.search()).error, undefined);
  assert.match(s.traces[1]!, /\tworker=reused\t/);
  const scored = s.scorer.scored.length;
  const request = s.session.session.request;
  let free = 16;
  s.deps.localRanker!.freemem = () => free * GB;
  s.session.session.request = async (spec) => {
    free = 1;
    return request(spec);
  };
  assert.match((await s.search()).error ?? "", /not enough free memory/);
  assert.equal(s.scorer.scored.length, scored);
  assert.deepEqual(s.workers.launches, ["dml"]);
  assert.equal(s.traces.length, 2);
});

test("startup rechecks the absolute deadline after taking an otherwise available worker lock", async (t) => {
  const start = Date.now();
  let clock = start;
  const s = setup({}, { start, now: () => clock, env: { KHEREP_LOCAL_TIMEOUT_MS: "1000" } });
  t.after(s.remove);
  s.deps.localRanker!.lock!.now = () => (clock = start + 1000);
  assert.match((await s.search()).error ?? "", /exceeded 1 s before the model loaded/);
  assert.equal(s.session.specs.length, 1);
  assert.deepEqual(s.workers.launches, []);
});

for (const refusal of ["unverified", "memory", "deadline"] as const) {
  test("GPU startup memory refusal does not start an ineligible CPU: " + refusal, async (t) => {
    const start = Date.now();
    let clock = start;
    const s = setup({}, { ...MAC, start, now: () => clock, env: { KHEREP_LOCAL_TIMEOUT_MS: "1000" } });
    t.after(s.remove);
    if (refusal === "unverified") verdicts(s, { coreml: { ok: true }, cpu: { ok: false } });
    bench(s, { coreml: benchEntry(100, 5200), cpu: benchEntry(100, 1600) });
    let readings = 0;
    s.deps.localRanker!.freemem = () => {
      readings++;
      if (readings === 3 && refusal === "deadline") clock = start + 1000;
      return (readings === 1 ? 8 : refusal === "memory" ? 1 : 2) * GB;
    };
    const expected = { unverified: /CPU device.*did not pass verify/, memory: /not enough free memory/, deadline: /exceeded 1 s before the model loaded/ };
    assert.match((await s.search()).error ?? "", expected[refusal]);
    assert.equal(s.session.specs.length, 1);
    assert.deepEqual(s.workers.launches, []);
    assert.deepEqual(s.traces, []);
  });
}

test("a late GPU load failure cannot fall back to an unverified CPU", async (t) => {
  const s = setup({ devices: { devices: { dml: { ok: true }, cpu: { ok: false } } } }, {
    failLoad: { dml: new ScorerError("ep-init", "synthetic GPU initialization failure") },
  });
  t.after(s.remove);
  assert.match((await s.search()).error ?? "", /no device of the local ranker passed verify/);
  assert.deepEqual(s.workers.launches, ["dml"]);
  assert.deepEqual(s.scorer.scored, []);
  assert.deepEqual(s.traces, []);
});

test("local recall checks the current pool and labels before reusing positive IDs", async (t) => {
  const s = setup({}, { env: { KHEREP_SEMANTIC_CONTEXT: "recall" } });
  t.after(s.remove);
  const cache: RecallRankingCache = { scope: "test-scope", revalidateLabels: async () => true };
  s.deps.recallCache = cache;
  const first = await s.search();
  assert.equal(first.error, undefined);
  assert.equal(cache.result?.reused, false);
  cache.hint = { binding: cache.result!.binding, ids: [first.items![0]!.id], truncated: true, createdAt: Date.now() };
  let labelChecks = 0;
  cache.revalidateLabels = async (ids) => {
    labelChecks++;
    assert.deepEqual(ids, cache.hint!.ids);
    return true;
  };
  const scored = s.scorer.scored.length;
  assert.deepEqual((await s.search()).items, first.items!.slice(0, 1));
  assert.equal(cache.result?.reused, true);
  assert.equal(s.session.specs.length, 2);
  assert.equal(s.scorer.scored.length, scored);
  assert.equal(s.traces.length, 1);

  const fresh = await s.search(QUERY + " rotation");
  assert.equal(fresh.error, undefined);
  assert.equal(cache.result?.reused, false);
  assert.notEqual(cache.result?.binding, cache.hint.binding);
  assert.equal(labelChecks, 1);
  assert.ok(s.scorer.scored.length > scored);
});

test("local recall misses on a different admitted model directory or GPU", async (t) => {
  const recall = { KHEREP_SEMANTIC_CONTEXT: "recall" };
  const first = setup({}, { env: recall });
  const second = setup({}, { env: recall });
  t.after(first.remove);
  t.after(second.remove);
  const firstCache: RecallRankingCache = { scope: "test-scope", revalidateLabels: async () => true };
  first.deps.recallCache = firstCache;
  const ranked = await first.search();
  assert.equal(ranked.error, undefined);
  assert.equal(firstCache.result?.reused, false);
  const hint = { binding: firstCache.result!.binding, ids: ranked.items!.map(item => item.id), truncated: false, createdAt: Date.now() };
  const unexpectedLabels = async () => { assert.fail("a mismatched binding must not validate labels"); };
  const secondCache: RecallRankingCache = { scope: "test-scope", hint, revalidateLabels: unexpectedLabels };
  second.deps.recallCache = secondCache;
  assert.equal((await second.search()).error, undefined);
  assert.equal(secondCache.result?.reused, false);
  assert.notEqual(secondCache.result?.binding, hint.binding);
  assert.ok(second.scorer.scored.length > 0);

  const before = first.session.specs.length;
  first.deps.env!.KHEREP_LOCAL_DEVICE = "cpu";
  firstCache.hint = hint;
  firstCache.revalidateLabels = unexpectedLabels;
  assert.match((await first.search()).error ?? "", new RegExp(GPU_REQUIRED));
  assert.equal(first.session.specs.length, before);
});

for (const scenario of ["approval", "memory", "deadline", "benchmark"] as const) {
  test("local recall rechecks " + scenario + " after waiting for current labels", async (t) => {
    const start = Date.now();
    let clock = start, free = 8 * GB;
    const s = setup({}, { env: { KHEREP_SEMANTIC_CONTEXT: "recall" }, start, now: () => clock });
    t.after(s.remove);
    s.deps.localRanker!.freemem = () => free;
    const firstCache: RecallRankingCache = { scope: "test-scope", revalidateLabels: async () => true };
    s.deps.recallCache = firstCache;
    const first = await s.search();
    assert.equal(first.error, undefined);
    assert.equal(firstCache.result?.reused, false);
    const scored = s.scorer.scored.length;
    const cache: RecallRankingCache = {
      scope: firstCache.scope,
      hint: { binding: firstCache.result!.binding, ids: first.items!.map(item => item.id), truncated: false, createdAt: clock },
      async revalidateLabels() {
        if (scenario === "approval") writeFileSync(path.join(s.box.home, "approval.json"), "{}");
        if (scenario === "memory") free = GB;
        if (scenario === "deadline") clock += 12_000;
        if (scenario === "benchmark") {
          bench(s, { dml: benchEntry(9_900, 5_288) });
          clock += 3_000;
        }
        return true;
      },
    };
    s.deps.recallCache = cache;
    const result = await s.search();
    const expected = { approval: /not the pinned one/, memory: /not enough free memory/, deadline: /exceeded.*revalidating/, benchmark: new RegExp(GPU_REQUIRED) };
    assert.match(result.error ?? "", expected[scenario]);
    assert.deepEqual(result.items, []);
    assert.equal(cache.result, undefined);
    assert.equal(s.scorer.scored.length, scored);
  });
}

test("local recall refuses cached IDs if the admitted model directory changes during label checks", async t => {
  const clock = Date.now();
  const s = setup({}, { env: RECALL, start: clock, now: () => clock });
  const replacement = fakeCache();
  t.after(s.remove);
  t.after(replacement.remove);
  assert.equal(replacement.id, s.box.id);
  assert.notEqual(replacement.models, s.box.models);
  const env = { ...s.deps.env, KHEREP_LOCAL_RANKER_HOME: s.box.home };
  s.deps.env = env;
  delete s.deps.localRanker!.home;

  const firstCache: RecallRankingCache = { scope: "test-scope", revalidateLabels: async () => true };
  s.deps.recallCache = firstCache;
  const first = await s.search();
  assert.equal(first.error, undefined);
  assert.equal(firstCache.result?.reused, false);
  const ids = first.items!.map(item => item.id);
  const scored = s.scorer.scored.length;
  let labelChecks = 0;
  const secondCache: RecallRankingCache = {
    scope: firstCache.scope, now: () => clock,
    hint: { binding: firstCache.result!.binding, ids, truncated: false, createdAt: clock },
    async revalidateLabels(currentIds) {
      labelChecks++;
      assert.deepEqual(currentIds, ids);
      env.KHEREP_LOCAL_RANKER_HOME = replacement.home;
      return true;
    },
  };
  s.deps.recallCache = secondCache;

  const result = await s.search();
  assert.equal(result.error, "semantic search did not run: the local ranker admission changed while revalidating cached labels");
  assert.deepEqual(result.items, []);
  assert.deepEqual([labelChecks, s.scorer.scored.length, secondCache.result], [1, scored, undefined]);
});

test("local recall refuses cached IDs when a pinned artifact changes without changing size", async (t) => {
  const s = setup({}, { env: { KHEREP_SEMANTIC_CONTEXT: "recall" } });
  t.after(s.remove);
  const firstCache: RecallRankingCache = { scope: "test-scope", revalidateLabels: async () => true };
  s.deps.recallCache = firstCache;
  const first = await s.search();
  assert.equal(first.error, undefined);
  assert.equal(firstCache.result?.reused, false);
  const scored = s.scorer.scored.length;
  const file = path.join(s.box.models, "model.onnx_data");
  const pinned = readFileSync(file);
  const altered = Buffer.from(pinned);
  altered[0] = altered[0]! ^ 1;
  const attempt: RecallRankingCache = {
    scope: firstCache.scope,
    hint: { binding: firstCache.result!.binding, ids: first.items!.map(item => item.id), truncated: false, createdAt: Date.now() },
    async revalidateLabels() {
      writeFileSync(file, altered);
      assert.equal(statSync(file).size, pinned.length);
      return true;
    },
  };
  s.deps.recallCache = attempt;

  const result = await s.search();
  assert.match(result.error ?? "", /^semantic search did not run: the local ranker file model\.onnx_data is missing or does not match its pin$/);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.titles, []);
  assert.equal(attempt.result, undefined);
  assert.equal(s.scorer.scored.length, scored);
});

// A recall that ranked once and returned its binding; `tick` replaces the
// clock of the broker process for one scenario.
async function primedRecall(t: TestContext) {
  const start = Date.now();
  const time: { clock: number; tick?: () => number } = { clock: start };
  const s = setup({}, { env: RECALL, start, now: () => time.tick?.() ?? time.clock });
  t.after(s.remove);
  const first: RecallRankingCache = { scope: "test-scope", revalidateLabels: async () => true };
  s.deps.recallCache = first;
  const ranked = await s.search();
  assert.equal(ranked.error, undefined);
  assert.equal(first.result?.reused, false);
  const hint = { binding: first.result!.binding, ids: ranked.items!.map(item => item.id), truncated: false, createdAt: start };
  const scored = s.scorer.scored.length;
  const deadline = start + 12_000;
  const refuse = async (cache: RecallRankingCache, expected: RegExp) => {
    s.deps.recallCache = cache;
    const result = await s.search();
    assert.match(result.error ?? "", expected);
    assert.deepEqual(result.items, []);
    assert.equal(cache.result, undefined);
    assert.equal(s.scorer.scored.length, scored);
  };
  return { s, start, time, hint, deadline, refuse };
}

test("local recall rechecks the deadline and memory before revalidating cached labels", async (t) => {
  const p = await primedRecall(t);
  let labelChecks = 0;
  const revalidateLabels = async () => { labelChecks++; return true; };
  await p.refuse({ scope: "test-scope", revalidateLabels,
    get hint() { p.time.clock = p.deadline; return p.hint; } }, /exceeded 12 s before revalidating cached labels/);
  p.time.clock = p.start;
  let reads = 0;
  p.s.deps.localRanker!.freemem = () => (++reads === 1 ? 8 : 1) * GB;
  await p.refuse({ scope: "test-scope", hint: p.hint, revalidateLabels }, /not enough free memory/);
  assert.equal(reads, 2);
  assert.equal(labelChecks, 0);
});

test("local recall applies a device override and the deadline that arrive during label checks", async (t) => {
  const p = await primedRecall(t);
  await p.refuse({ scope: "test-scope", hint: p.hint, async revalidateLabels() {
    p.s.deps.env!.KHEREP_LOCAL_DEVICE = "cpu";
    return true;
  } }, new RegExp(GPU_REQUIRED));
  delete p.s.deps.env!.KHEREP_LOCAL_DEVICE;
  let reads = 0, labelChecks = 0;
  p.s.deps.localRanker!.freemem = () => {
    if (++reads === 3) p.time.clock = p.deadline;
    return 16 * GB;
  };
  await p.refuse({ scope: "test-scope", hint: p.hint, async revalidateLabels() { labelChecks++; return true; } },
    /exceeded 12 s while revalidating cached labels/);
  assert.deepEqual([reads, labelChecks], [3, 1]);
});

// The third cache clock read is the final freshness check before the file
// verification; the broker clock reaches the deadline on its next calls.
for (const [late, expected] of [[1, /before verifying cached model files/], [2, /while verifying cached model files/], [3, /before the model loaded/]] as const) {
  test("local recall stops at the deadline around the cached model file check (" + late + ")", async (t) => {
    const p = await primedRecall(t);
    let cacheReads = 0, reads = 0;
    p.time.tick = () => cacheReads >= 3 && ++reads >= late ? p.deadline : p.time.clock;
    await p.refuse({ scope: "test-scope", hint: p.hint, now: () => { cacheReads++; return p.hint.createdAt; },
      revalidateLabels: async () => true }, expected);
    assert.deepEqual([cacheReads, reads], [3, late]);
  });
}
