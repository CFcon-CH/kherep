// Unit tests for the `local` backend parts (issue #1028): cache paths, pair
// assembly with passage-only truncation, the lock, and the scorer against stub
// runtime packages loaded through createRequire. No model, no network.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { cacheHome } from "./confluence-local-cache.mts";
import { EncodeError, pairIds, passageOf, rankOrder, roundScore } from "./confluence-local-encode.mts";
import { acquireLock, LOCK_FILE, LOCK_MAX_AGE_MS } from "./confluence-local-lock.mts";
import { LOCAL_PIN } from "./confluence-local-manifest.mts";
import { createScorer, ScorerError, sessionOptions } from "./confluence-local-scorer.mts";
import { fakeCache, sha } from "./local-ranker.fixture.mts";

test("cache home: override, then per OS in the local (not roaming) profile", () => {
  assert.equal(cacheHome({ KHEREP_LOCAL_RANKER_HOME: "/x/y" }, "linux", "/h"), path.resolve("/x/y"));
  assert.equal(cacheHome({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32", "C:\\Users\\u"), "C:\\Users\\u\\AppData\\Local\\kherep\\local-ranker");
  assert.equal(cacheHome({}, "win32", "C:\\Users\\u"), "C:\\Users\\u\\AppData\\Local\\kherep\\local-ranker");
  assert.equal(cacheHome({}, "darwin", "/Users/u"), "/Users/u/Library/Caches/kherep/local-ranker");
  assert.equal(cacheHome({ XDG_CACHE_HOME: "/c" }, "linux", "/home/u"), "/c/kherep/local-ranker");
  assert.equal(cacheHome({}, "linux", "/home/u"), "/home/u/.cache/kherep/local-ranker");
});

test("pair ids: <s> q </s> </s> p </s>, the passage cut, the query kept whole", () => {
  assert.deepEqual(pairIds([10, 11], [20, 21, 22], 512), [0, 10, 11, 2, 2, 20, 21, 22, 2]);
  assert.deepEqual(pairIds([10, 11], [20, 21, 22, 23], 8), [0, 10, 11, 2, 2, 20, 21, 2]);
  assert.equal(pairIds(Array(300).fill(5), Array(600).fill(6)).length, 512);
  assert.throws(() => pairIds(Array(508).fill(5), [6]), EncodeError, "no room for a passage token");
  assert.equal(pairIds(Array(507).fill(5), [6, 7]).length, 512);
  assert.equal(passageOf({ title: "T", excerpt: "" }), "T");
  assert.equal(passageOf({ title: "T", excerpt: "E" }), "T\nE");
});

test("ranking: 0.01 grid, ties by pool position then page id; never -0", () => {
  assert.equal(roundScore(-0.001), 0);
  assert.equal(Object.is(roundScore(-0.004), 0), true);
  assert.equal(roundScore(5.26171875), 5.26);
  assert.deepEqual(rankOrder([{ id: "9" }, { id: "1" }, { id: "5" }], [1.004, 0.996, 2]), [2, 0, 1]);
  assert.throws(() => rankOrder([{ id: "1" }], []), EncodeError);
});

test("lock: one holder; a live holder blocks until the deadline; old or dead holders are stale", async (t) => {
  const box = fakeCache();
  t.after(box.remove);
  const held = await acquireLock(box.home, Date.now() + 1000);
  assert.ok(!("error" in held));
  let clock = 1_000;
  const second = await acquireLock(box.home, 1_300, { now: () => clock, sleep: async (ms) => { clock += ms; }, alive: () => true });
  assert.deepEqual(second, { error: "the local ranker is busy" });
  await held.release();
  assert.equal(existsSync(path.join(box.home, LOCK_FILE)), false);
  writeFileSync(path.join(box.home, LOCK_FILE), JSON.stringify({ pid: 1, at: Date.now() - LOCK_MAX_AGE_MS - 1 }));
  const old = await acquireLock(box.home, Date.now(), { alive: () => true });
  assert.ok(!("error" in old), "an over-age lock is taken over even with a live pid");
  // A takeover's release never removes another holder's lock.
  writeFileSync(path.join(box.home, LOCK_FILE), JSON.stringify({ pid: 2, at: Date.now(), token: "other" }));
  await old.release();
  assert.match(readFileSync(path.join(box.home, LOCK_FILE), "utf8"), /"other"/);
});

test("session options are fixed per device: DirectML without memory pattern, CoreML MLProgram on CPU and GPU", () => {
  const base = { executionMode: "sequential", graphOptimizationLevel: "all", intraOpNumThreads: 4, interOpNumThreads: 1, logSeverityLevel: 3 };
  assert.deepEqual(sessionOptions("dml"), { ...base, enableMemPattern: false, executionProviders: [{ name: "dml" }] });
  assert.deepEqual(sessionOptions("coreml"), { ...base, executionProviders: [{ name: "coreml", coreMlFlags: 0x30 }] });
  assert.deepEqual(sessionOptions("cpu"), { ...base, executionProviders: ["cpu"] });
});

// Two CommonJS stubs named like the real packages. The ORT stub records the
// session options and the fed ids; its behaviour is chosen by a file.
function stubRuntime(home: string, mode: string) {
  const root = path.join(home, "rt");
  const put = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  };
  put("package.json", "{}");
  put("node_modules/@huggingface/tokenizers/package.json", JSON.stringify({ name: "@huggingface/tokenizers", main: "index.js" }));
  put("node_modules/@huggingface/tokenizers/index.js", `class Tokenizer {
    constructor(json, config) { this.special = json.special ?? { "<s>": 0, "</s>": 2 }; }
    encode(text, o) { if (o.add_special_tokens !== false) throw new Error("specials"); return { ids: [...text].map((c) => 100 + c.charCodeAt(0) % 50) }; }
    token_to_id(t) { return this.special[t]; } }
  module.exports = { Tokenizer };`);
  put("node_modules/onnxruntime-node/package.json", JSON.stringify({ name: "onnxruntime-node", main: "index.js" }));
  put("node_modules/onnxruntime-node/index.js", `const mode = ${JSON.stringify(mode)};
  globalThis.__ortCalls = [];
  class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } }
  const InferenceSession = { async create(file, options) {
    globalThis.__ortCalls.push({ file, options });
    if (mode === "init") throw new Error("DML device lost\\nmore");
    if (mode === "oom") throw new Error("bad_alloc");
    return { inputNames: mode === "inputs" ? ["input_ids", "token_type_ids", "attention_mask"] : ["input_ids", "attention_mask"], outputNames: ["logits"],
      async run(feeds) { globalThis.__ortCalls.push({ ids: Array.from(feeds.input_ids.data, Number), dims: feeds.input_ids.dims });
        return { logits: { data: new Float32Array([mode === "nan" ? NaN : feeds.input_ids.dims[1] / 10]) } }; },
      async release() { globalThis.__ortCalls.push("release"); } }; } };
  module.exports = { InferenceSession, Tensor };`);
  return root;
}

const calls = () => (globalThis as unknown as { __ortCalls: unknown[] }).__ortCalls;

test("scorer: loads the runtime from the cache, encodes without specials, feeds int64 batch-1 pairs", async (t) => {
  const box = fakeCache();
  t.after(box.remove);
  writeFileSync(path.join(box.models, "tokenizer.json"), "{}");
  const scorer = await createScorer({ runtime: stubRuntime(box.home, "ok"), models: box.models, device: "dml" });
  const logit = await scorer.score("ab", "xyz");
  assert.equal(logit, Math.fround(0.9), "the float32 logit of 9 positions");
  const [create, run] = calls() as [{ file: string; options: Record<string, unknown> }, { ids: number[]; dims: number[] }];
  assert.equal(create.file, path.join(box.models, "model.onnx"));
  assert.deepEqual(create.options, sessionOptions("dml"));
  assert.deepEqual(run.dims, [1, 9]);
  assert.deepEqual([run.ids[0], run.ids[3], run.ids[4], run.ids[8]], [0, 2, 2, 2]);
  await scorer.release();
  assert.equal(calls().at(-1), "release");
});

for (const [mode, kind, message] of [
  ["init", "ep-init", /could not start dml: DML device lost$/],
  ["oom", "oom", /ran out of memory on dml/],
  ["inputs", "inputs", /does not have the expected inputs/],
] as const) {
  test(`scorer: a ${mode} failure is a typed ${kind} error`, async (t) => {
    const box = fakeCache();
    t.after(box.remove);
    writeFileSync(path.join(box.models, "tokenizer.json"), "{}");
    await assert.rejects(createScorer({ runtime: stubRuntime(box.home, mode), models: box.models, device: "dml" }),
      (error: unknown) => error instanceof ScorerError && error.kind === kind && message.test(error.message));
  });
}

test("scorer: a non-finite logit, unexpected special tokens and a missing runtime fail closed", async (t) => {
  const box = fakeCache();
  t.after(box.remove);
  writeFileSync(path.join(box.models, "tokenizer.json"), "{}");
  const nan = await createScorer({ runtime: stubRuntime(box.home, "nan"), models: box.models, device: "cpu" });
  await assert.rejects(nan.score("a", "b"), /invalid score/);
  writeFileSync(path.join(box.models, "tokenizer.json"), JSON.stringify({ special: { "<s>": 1, "</s>": 2 } }));
  await assert.rejects(createScorer({ runtime: stubRuntime(box.home, "ok"), models: box.models, device: "cpu" }), /expected special tokens/);
  await assert.rejects(createScorer({ runtime: path.join(box.home, "absent"), models: box.models, device: "cpu" }),
    (error: unknown) => error instanceof ScorerError && error.kind === "load");
  // A broken tokenizer file on a GPU is a load failure, never a GPU start failure that would allow the CPU retry.
  writeFileSync(path.join(box.models, "tokenizer.json"), "{not json");
  await assert.rejects(createScorer({ runtime: stubRuntime(box.home, "ok"), models: box.models, device: "dml" }),
    (error: unknown) => error instanceof ScorerError && error.kind === "load" && /^the local tokenizer could not load: /.test(error.message));
});

test("the manifest pins the runtime lockfile it ships", () => {
  const lock = readFileSync(path.join(import.meta.dirname, "local-ranker", "runtime", "package-lock.json"), "utf8");
  assert.equal(sha(lock), LOCAL_PIN.runtime.lockSha256);
  const packages = JSON.parse(lock).packages as Record<string, { version: string }>;
  assert.equal(packages["node_modules/onnxruntime-node"]!.version, LOCAL_PIN.runtime.onnxruntime);
  assert.equal(packages["node_modules/@huggingface/tokenizers"]!.version, LOCAL_PIN.runtime.tokenizers);
});
