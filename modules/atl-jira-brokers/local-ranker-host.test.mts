// Tests for the local-ranker host tooling around the injected parts (issue
// #1069): verify against a committed reference through stub runtime packages,
// the CLI run as a process, the typed consent read from stdin, and the bench
// child refusing unpinned files. Every run points at a temporary cache home;
// no model, no onnxruntime, no network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { runtimeDir } from "./confluence-local-cache.mts";
import { pairIds } from "./confluence-local-encode.mts";
import { benchChild, spawnRun } from "./local-ranker/bench.mts";
import { verify } from "./local-ranker/cli.mts";
import { idsDigest } from "./local-ranker/probe.mts";
import { fakeCache } from "./local-ranker.fixture.mts";

const CLI = path.join(import.meta.dirname, "local-ranker", "cli.mts");
const enc = (text: string) => [...text].map((c) => 100 + (c.charCodeAt(0) % 50));
const PAIRS = [{ query: "hi", passage: "a panda" }, { query: "what is a panda", passage: "the giant panda" }];

// CommonJS stubs named like the real packages, in the fixture's runtime
// directory. The ORT stub offers only the CPU provider and scores a pair as
// its length / 10 in float32.
function stubRuntime(cache: ReturnType<typeof fakeCache>) {
  const modules = path.join(path.relative(cache.home, runtimeDir(cache.home, cache.manifest)), "node_modules");
  cache.write(path.join(modules, "@huggingface", "tokenizers", "index.js"), `class Tokenizer {
    encode(text) { return { ids: [...text].map((c) => 100 + c.charCodeAt(0) % 50) }; }
    token_to_id(t) { return { "<s>": 0, "</s>": 2 }[t]; } }
  module.exports = { Tokenizer };`);
  cache.write(path.join(modules, "onnxruntime-node", "index.js"), `class Tensor { constructor(type, data, dims) { this.data = data; this.dims = dims; } }
  const InferenceSession = { async create() { return { inputNames: ["input_ids", "attention_mask"], outputNames: ["logits"],
    async run(feeds) { return { logits: { data: new Float32Array([feeds.input_ids.dims[1] / 10]) } }; }, async release() {} }; } };
  module.exports = { InferenceSession, Tensor, listSupportedBackends: () => [{ name: "cpu" }] };`);
}

function probeFile(cache: ReturnType<typeof fakeCache>, name: string, tamper = false): string {
  const reference = PAIRS.map((p) => {
    const ids = pairIds(enc(p.query), enc(p.passage));
    return { ids_sha256: tamper ? idsDigest([0]) : idsDigest(ids), logit: Math.fround(ids.length / 10) };
  });
  const file = path.join(cache.home, name);
  writeFileSync(file, JSON.stringify({ pairs: PAIRS, reference: { pairs: reference } }));
  return file;
}

test("verify with a committed reference writes devices.json and prints one tab-separated line per device", async (t) => {
  const cache = fakeCache({ devices: false });
  t.after(cache.remove);
  stubRuntime(cache);
  const lines: string[] = [];
  const deps = { env: { KHEREP_LOCAL_RANKER_HOME: cache.home }, platform: "win32", arch: "x64", manifest: cache.manifest,
    log: (line: string) => lines.push(line), stopWorker: async () => true };
  assert.equal(await verify({ ...deps, probeFile: probeFile(cache, "probe.json") }), 0, lines.join("\n"));
  assert.deepEqual(lines.slice(1), ["verify\ttokens=ok", "verify\tdml\tdisabled=no-ep", "verify\tcpu\tok\tmax_delta=0.00000"]);
  const record = JSON.parse(readFileSync(path.join(cache.home, "devices.json"), "utf8"));
  assert.deepEqual([record.manifest, record.reference, record.tokens, record.devices.cpu.ok], [cache.id, "ok", "ok", true]);
  lines.length = 0;
  assert.equal(await verify({ ...deps, probeFile: probeFile(cache, "probe-tampered.json", true) }), 1, "failed token parity fails verify");
  assert.equal(lines[1], "verify\ttokens=fail");
});

test("verify on this host's platform and arch, with the default stop of a worker that is not running", async (t) => {
  const cache = fakeCache({ devices: false });
  t.after(cache.remove);
  stubRuntime(cache);
  const lines: string[] = [];
  const deps = { env: { KHEREP_LOCAL_RANKER_HOME: cache.home }, manifest: cache.manifest, log: (line: string) => lines.push(line) };
  assert.equal(await verify({ ...deps, probeFile: probeFile(cache, "probe.json") }), 0, lines.join("\n"));
  assert.equal(lines[0], "verify\ttokens=ok", "no worker was running, so none was stopped");
  assert.equal(lines.at(-1), "verify\tcpu\tok\tmax_delta=0.00000");
});

function runCli(home: string, args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 30_000, env: { ...process.env, KHEREP_LOCAL_RANKER_HOME: home } });
}

test("the CLI as a process: status, refusals and usage exit codes, and an error class only", (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "kherep-local-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const status = runCli(home, ["status"]);
  assert.equal(status.status, 0);
  assert.deepEqual(status.stdout.trim().split(/\r?\n/),
    [`home\t${path.resolve(home)}`, "approval.json\tabsent", "devices.json\tabsent", "bench.json\tabsent"]);
  assert.equal(runCli(home, ["approve"]).status, 2, "approve without a terminal");
  assert.equal(runCli(home, ["verify"]).status, 2, "verify before approve");
  assert.equal(runCli(home, ["bench", "--runs", "2"]).status, 2, "bench before approve");
  assert.equal(runCli(home, ["bench"]).status, 2, "bench with the default runs");
  assert.equal(runCli(home, ["bench", "--runs", "many"]).status, 2, "an unreadable run count falls back to the default");
  const usage = runCli(home, []);
  assert.equal(usage.status, 2);
  assert.equal(usage.stdout, "");
  const child = runCli(home, ["bench-child", home, home, "cpu"]);
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.match(child.stderr, /^local-ranker failed: Error$/m);
  assert.equal(existsSync(path.join(home, "approval.json")), false);
});

test("approve reads the typed word from stdin by default; any other word downloads nothing", (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "kherep-local-ask-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const driver = path.join(home, "driver.mjs");
  writeFileSync(driver, `const [cli, home] = process.argv.slice(2);
const { approve } = await import(cli);
process.exitCode = 40 + await approve({ interactive: true, env: { KHEREP_LOCAL_RANKER_HOME: home }, platform: "win32", arch: "x64" });\n`);
  const run = spawnSync(process.execPath, [driver, pathToFileURL(CLI).href, home], { input: "no\n", encoding: "utf8", timeout: 30_000 });
  assert.equal(run.status, 41, run.stderr);
  assert.equal(existsSync(path.join(home, "approval.json")), false);
  assert.equal(existsSync(path.join(home, "models")), false);
});

test("the bench child refuses files that are not the pinned ones, and the parent records the child's exit", async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "kherep-local-bench-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await assert.rejects(benchChild(home, home, "cpu"), /^Error: pin$/);
  assert.deepEqual(await spawnRun(home, home)("cpu"), { error: "exit-1" });
});
