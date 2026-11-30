// Tests for the `local` backend (issue #1028) with fake model files and a fake
// scorer: selection, the unchanged pool, the deterministic order, the trace
// grammar, and one test per fail-closed reason. Synthetic text only.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { LOCAL_RANKING, rankingBackend } from "../../codex/hooks/kb-recall-evidence.mts";
import { ScorerError } from "./confluence-local-scorer.mts";
import { semanticSearch } from "./confluence-semantic.mts";
import { GPU_REQUIRED, LOCAL_TRACE, localProposals, type LocalDeps } from "./confluence-semantic-local.mts";
import { fakeCache, fakeScorer, inProcessWorkers, type CacheOptions } from "./local-ranker.fixture.mts";
import { PAGES, recordingSession } from "./semantic-model.fixture.mts";

const QUERY = "credential nightly job rotation";
const TITLE = (id: string) => PAGES.byId.get(id)!.title;
const GB = 1024 ** 3;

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
  ["memory short", {}, { freemem: 2 }, /not enough free memory for the local ranker \(need 2\.9 GB, free 2\.0 GB\)/],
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
