// Issue #1028: the Codex recall accepts KHEREP_SEMANTIC_BACKEND=local with its
// strict summary and at most one local ranking line, passes the recall marker
// to the broker, and never lets one backend's ranking line pass as the other's.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { recall, type BrokerResult } from "./kb-recall.mts";

const QUERY = "How does the synthetic dispatch queue verify owner delivery?";
const LOCAL = "semantic-trace\tbackend=local\tstatus=hit";
const LOCAL_RANK = "semantic-trace\tbackend=local\tmodel=bge-reranker-v2-m3\tmodel_sha256=f009aa6c6cf2\tengine=ort-1.31.1"
  + "\tdevice=dml\tfallback=none\tworker=started\tcandidates=40\tpool_ms=310\tload_ms=4200\tmodel_ms=900";
const TERRA_RANK = "semantic-trace\tbackend=model:codex\tmodel=gpt-6.1-terra\tcandidates=40\tpool_ms=1\tmodel_ms=2\tinput_tokens=3\toutput_tokens=4";
const HIT = JSON.stringify({ status: "hit", count: 1, truncated: false,
  hits: [{ id: "1234", title: "A synthetic queue", evidence: "evidence-confirmed", url: "https://wiki.example.test/wiki/spaces/KB/pages/1234" }] });

function harness(t: TestContext, backend: string, result: BrokerResult) {
  const root = mkdtempSync(path.join(tmpdir(), "kherep-recall-local-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "codex");
  mkdirSync(path.join(home, "kherep"), { recursive: true });
  mkdirSync(path.join(workspace, "tools"), { recursive: true });
  writeFileSync(path.join(home, "kherep", "confluence.json"), '{"spaceKey":"KB","spaceId":"90"}');
  writeFileSync(path.join(workspace, "tools", "atl-confluence.mts"), "throw new Error('fixture requires its injected broker');\n");
  const markers: (string | undefined)[] = [];
  const traces: string[] = [];
  const fetch = () => recall({ cwd: workspace, prompt: QUERY }, {
    env: { KHEREP_WORKSPACE: workspace, CODEX_HOME: home, KHEREP_SEMANTIC_BACKEND: backend, KHEREP_CREDENTIALS_ROOT: path.join(workspace, "vault") },
    timeoutMs: 15000, trace: (line) => traces.push(line),
    async run(_file, _args, options) {
      markers.push(options.env.KHEREP_SEMANTIC_CONTEXT);
      return result;
    },
  });
  return { fetch, markers, traces };
}

test("backend=local with one local ranking line is accepted and shown as backend=local", async (t) => {
  const f = harness(t, "local", { exit: 0, stdout: HIT, stderr: LOCAL_RANK + "\n" + LOCAL });
  assert.deepEqual(await f.fetch(), { status: "hit", text: "KB RECALL (backend=local, hits=1):\n1234 | evidence-confirmed | A synthetic queue" });
  assert.deepEqual(f.markers, ["recall"], "the broker learns it runs inside the recall budget");
  assert.equal(f.traces[0], LOCAL_RANK);
});

for (const fallback of ["bench-slow", "bench-unavailable", "memory"]) {
  test("the Codex parser retains the local trace for " + fallback, async (t) => {
    const trace = LOCAL_RANK.replace("device=dml\tfallback=none", `device=cpu\tfallback=${fallback}`);
    const f = harness(t, "local", { exit: 0, stdout: HIT, stderr: trace + "\n" + LOCAL });
    assert.equal((await f.fetch())?.status, "hit");
    assert.equal(f.traces[0], trace);
  });
}

test("backend=local without a ranking line (empty pool or failure) is still read by its summary", async (t) => {
  const f = harness(t, "local", { exit: 2, stdout: '{"status":"unavailable"}', stderr: "semantic-trace\tbackend=local\tstatus=unavailable" });
  assert.deepEqual(await f.fetch(), { status: "unavailable", text: "KB RECALL unavailable: search could not run" });
});

const crossed: [string, string, string][] = [
  ["a local ranking line under model", "model", LOCAL_RANK + "\nsemantic-trace\tbackend=model:codex\tstatus=hit"],
  ["a Terra ranking line under local", "local", TERRA_RANK + "\n" + LOCAL],
  ["a local ranking line under twg", "twg", LOCAL_RANK + "\nsemantic-trace\tbackend=twg\tstatus=hit"],
  ["two local ranking lines", "local", LOCAL_RANK + "\n" + LOCAL_RANK + "\n" + LOCAL],
  ["a local summary under model", "model", "semantic-trace\tbackend=local\tstatus=hit"],
  ["a local ranking line with an unknown device", "local", LOCAL_RANK.replace("device=dml", "device=cuda") + "\n" + LOCAL],
  ["a local ranking line with an unknown worker state", "local", LOCAL_RANK.replace("worker=started", "worker=other") + "\n" + LOCAL],
  ["a local ranking line without the worker field", "local", LOCAL_RANK.replace("\tworker=started", "") + "\n" + LOCAL],
  ["a local ranking line with an unknown fallback", "local", LOCAL_RANK.replace("fallback=none", "fallback=other") + "\n" + LOCAL],
];

for (const [name, backend, stderr] of crossed) {
  test("rejects " + name, async (t) => {
    const f = harness(t, backend, { exit: 0, stdout: HIT, stderr });
    assert.deepEqual(await f.fetch(), { status: "unavailable", text: "KB RECALL unavailable: invalid broker result" });
  });
}

test("an unknown backend still never reaches the broker", async (t) => {
  const f = harness(t, "rovo", { exit: 0, stdout: HIT, stderr: LOCAL });
  assert.deepEqual(await f.fetch(), { status: "unavailable", text: "KB RECALL unavailable: unsupported semantic backend" });
  assert.deepEqual(f.markers, []);
});
