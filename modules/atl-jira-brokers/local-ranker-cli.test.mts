// Tests for the source-only local-ranker tooling (issue #1028): consent,
// pinned download, verify with and without a committed reference, bench and
// the pin gate. Injected fetch, npm and child runs; no network, no model.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { readiness } from "./confluence-local-cache.mts";
import { LOCAL_PIN } from "./confluence-local-manifest.mts";
import { approve, bench, status, verify, type CliDeps } from "./local-ranker/cli.mts";
import { syntheticPool } from "./local-ranker/bench.mts";
import { idsDigest, loadProbe } from "./local-ranker/probe.mts";
import { fakeCache, sha } from "./local-ranker.fixture.mts";

const BYTES: Record<string, string> = { "model.onnx": "fake graph", "model.onnx_data": "fake weights",
  "tokenizer.json": "{\"fake\":\"tokenizer\"}", "tokenizer_config.json": "{\"fake\":\"config\"}" };

function tool(cache: ReturnType<typeof fakeCache>, over: Partial<CliDeps> = {}) {
  const lines: string[] = [];
  const fetched: string[] = [];
  const manifest = { ...cache.manifest, runtime: { ...cache.manifest.runtime, lockSha256: LOCAL_PIN.runtime.lockSha256 } };
  const deps: CliDeps = {
    env: { KHEREP_LOCAL_RANKER_HOME: cache.home }, platform: "win32", arch: "x64", manifest, log: (line) => lines.push(line),
    interactive: true, ask: async () => "approve",
    fetch: async (url) => {
      fetched.push(url);
      const name = Object.keys(BYTES).find((n) => url.endsWith("/" + n))!;
      return { ok: true, status: 200, body: new Blob([BYTES[name]!]).stream() };
    },
    npm: async () => 0,
    ...over,
  };
  return { deps, lines, fetched, manifest };
}

test("approve refuses without an interactive terminal and downloads nothing", async (t) => {
  const cache = fakeCache({ approval: false });
  t.after(cache.remove);
  const run = tool(cache, { interactive: false });
  assert.equal(await approve(run.deps), 2);
  assert.match(run.lines.join("\n"), /requires an interactive terminal/);
  assert.deepEqual(run.fetched, []);
});

test("approve refuses a platform without a runtime build and a lockfile that is not the pinned one", async (t) => {
  const cache = fakeCache({ approval: false });
  t.after(cache.remove);
  const unbuilt = tool(cache, { platform: "sunos" });
  assert.equal(await approve(unbuilt.deps), 2);
  assert.match(unbuilt.lines.join("\n"), /sunos\/x64/);
  // The fixture manifest pins a fake lock hash, never the committed lockfile's.
  const unpinned = tool(cache, { manifest: cache.manifest });
  assert.equal(await approve(unpinned.deps), 2);
  assert.deepEqual([...unbuilt.fetched, ...unpinned.fetched], []);
  assert.equal(existsSync(path.join(cache.home, "approval.json")), false);
});

test("approve without the typed word downloads nothing; the plan names every URL, size and sha256", async (t) => {
  const cache = fakeCache({ approval: false });
  t.after(cache.remove);
  const run = tool(cache, { ask: async () => "yes" });
  assert.equal(await approve(run.deps), 1);
  assert.deepEqual(run.fetched, []);
  const plan = run.lines.join("\n");
  for (const file of run.manifest.files) {
    assert.ok(plan.includes(`https://huggingface.co/${file.repo}/resolve/${file.revision}/${file.path}`));
    assert.ok(plan.includes(file.sha256));
  }
  assert.match(plan, /onnxruntime-node@1\.31\.1/);
  assert.equal(existsSync(path.join(cache.home, "approval.json")), false);
});

test("a hash mismatch leaves no approval and no partial file", async (t) => {
  const cache = fakeCache({ approval: false, skipFile: "model.onnx_data" });
  t.after(cache.remove);
  fs.rmSync(cache.models, { recursive: true });
  const run = tool(cache, { fetch: async () => ({ ok: true, status: 200, body: new Blob(["tampered!!"]).stream() }) });
  assert.equal(await approve(run.deps), 1);
  assert.match(run.lines.at(-1)!, /does not match its pin.*No approval was written/);
  assert.equal(existsSync(path.join(cache.home, "approval.json")), false);
  assert.deepEqual(readdirSync(cache.models).filter((n) => n.includes(".part-")), []);
});

test("approve fetches, installs from the lockfile with --ignore-scripts and writes the approval last", async (t) => {
  const cache = fakeCache({ approval: false });
  t.after(cache.remove);
  fs.rmSync(cache.models, { recursive: true });
  const npmCalls: string[][] = [];
  const run = tool(cache, { npm: async (args, cwd) => { npmCalls.push([...args, path.basename(cwd)]); return 0; } });
  assert.equal(await approve(run.deps), 0, run.lines.join("\n"));
  assert.equal(run.fetched.length, 4);
  assert.deepEqual(npmCalls[0]!.slice(0, 2), ["ci", "--ignore-scripts"]);
  const approval = JSON.parse(readFileSync(path.join(cache.home, "approval.json"), "utf8"));
  assert.equal(approval.files.length, 4);
  const other = fakeCache({ approval: false });
  t.after(other.remove);
  const failing = tool(other, { npm: async () => 1 });
  assert.equal(await approve(failing.deps), 1);
});

test("verify without a committed reference records it, and the broker then names that reason", async (t) => {
  const cache = fakeCache({ devices: false });
  t.after(cache.remove);
  const probeFile = path.join(cache.home, "probe-unreferenced.json");
  fs.writeFileSync(probeFile, JSON.stringify({ pairs: [{ query: "q", passage: "p" }], reference: null }));
  const run = tool(cache, { manifest: cache.manifest, probeFile });
  assert.equal(await verify(run.deps), 1);
  assert.match(run.lines.join("\n"), /reference token ids and logits are not committed/);
  const ready = await readiness({ env: {}, platform: "win32", arch: "x64", home: cache.home, manifest: cache.manifest });
  assert.deepEqual(ready, { error: "the local ranker has no committed reference scores yet, so no device is verified" });
  const bare = fakeCache({ approval: false });
  t.after(bare.remove);
  const unapproved = tool(bare);
  assert.equal(await verify(unapproved.deps), 2);
});

test("bench records the worst run and peak RSS per device and reports the pin gate", async (t) => {
  const cache = fakeCache({ bench: false });
  t.after(cache.remove);
  const totals: Record<string, number[]> = { dml: [6000, 9000, 7000], cpu: [20_000, 21_000, 19_000] };
  const run = tool(cache, { manifest: cache.manifest, spawnRun: async (device) => {
    const total = totals[device]!.shift()!;
    return { hash_ms: 900, load_ms: 3000, model_ms: total - 3900, total_ms: total, rss_mb: device === "cpu" ? 4200 : 3100 };
  } });
  assert.equal(await bench({ ...run.deps, runs: 3 }), 0);
  const record = JSON.parse(readFileSync(path.join(cache.home, "bench.json"), "utf8"));
  assert.deepEqual(record.devices.dml, { hash_ms: 900, load_ms: 3000, model_ms: 3100, worst_ms: 9000, rss_mb: 3100 });
  assert.equal(record.devices.cpu.worst_ms, 21_000);
  assert.match(run.lines.at(-1)!, /^pin_gate\tpass\tdml worst_ms=9000\tgate_ms=10000$/);
  const slow = tool(cache, { manifest: cache.manifest, spawnRun: async () => ({ hash_ms: 1, load_ms: 1, model_ms: 1, total_ms: 12_000, rss_mb: 1 }) });
  await bench({ ...slow.deps, runs: 1 });
  assert.match(slow.lines.at(-1)!, /^pin_gate\tfail/);
  const broken = tool(cache, { manifest: cache.manifest, spawnRun: async () => ({ error: "exit-1" }) });
  await bench({ ...broken.deps, runs: 2 });
  assert.match(broken.lines.join("\n"), /error=exit-1/);
  assert.match(broken.lines.at(-1)!, /worst_ms=none/);
  const lines: string[] = [];
  await status({ ...run.deps, log: (line) => lines.push(line) });
  assert.match(lines.join("\n"), /bench\.json\tcurrent/);
});

test("the probe set covers German, near-ties, the card pairs and truncation; the pool shape is POOL_CAP", () => {
  const probe = loadProbe();
  assert.equal(probe.pairs.length, 14);
  assert.ok(probe.pairs.some((p) => /ß/.test(p.query)) && probe.pairs.some((p) => p.passage.length > 10_000));
  assert.equal(probe.reference?.pairs.length, probe.pairs.length, "the lead's reference covers every pair");
  assert.ok(probe.reference!.pairs.every((p) => /^[0-9a-f]{64}$/.test(p.ids_sha256) && Number.isFinite(p.logit)));
  const ref = JSON.parse(readFileSync(path.join(import.meta.dirname, "local-ranker", "probe.json"), "utf8")).reference;
  assert.equal(ref.weights, "BAAI/bge-reranker-v2-m3@953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e");
  // BAAI's model card pairs: "hi" scores far below the panda passage.
  assert.ok(ref.pairs[0].logit < -8 && ref.pairs[1].logit > 5);
  assert.equal(idsDigest([0, 1, 2]), sha("[0,1,2]"), "the digest of the compact JSON id array, as Python's json.dumps(ids, separators=(',', ':'))");
  const pool = syntheticPool();
  assert.equal(pool.length, 65);
  assert.ok(pool.slice(40).every((entry) => entry.excerpt.length > 0 && entry.excerpt.length <= 240));
});

test("the source-only tooling is projected nowhere and imported by no installed module", () => {
  const repo = path.resolve(import.meta.dirname, "..", "..");
  for (const site of ["bootstrap/install.sh", "bootstrap/drift-check.sh", "bootstrap/smoke-test.sh", "codex/install.mts", "claude/hooks/drift-managed-pairs.mts"]) {
    assert.doesNotMatch(readFileSync(path.join(repo, site), "utf8"), /local-ranker\//, site);
  }
  for (const name of readdirSync(import.meta.dirname).filter((n) => /^confluence-.*\.mts$/.test(n) && !n.endsWith(".test.mts"))) {
    assert.doesNotMatch(readFileSync(path.join(import.meta.dirname, name), "utf8"), /from ["']\.\/local-ranker\//, name);
  }
});
