#!/usr/bin/env node
// Issue #1031. One search through a fake broker (lib/kb-recall-broker.fixture.mts):
// the three-part verdict, the backend label, the failure reason without query
// text, the hard kill at the budget, and the deadline derived from the entry.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { EMPTY_STDOUT, HIT_STDOUT, hitLine, sandbox, TRACE } from "../kb-recall.fixture.mts";
import {
  entryStart, failureReason, READER_WINDOW_MS, releaseReader, runRecall, SAFETY_MARGIN_MS, SEARCH_CAP_MS, searchBudget,
} from "./kb-recall-search.mts";

const box = sandbox();
test.after(() => box.remove());
const QUERY = "- why does the dispatch guard deny a brief with a recall block";
const search = (spec: Parameters<typeof box.script>[0], budgetMs = 10_000, workspace = box.workspace, configPath = box.config) =>
  runRecall({ workspace, query: QUERY, budgetMs, configPath, env: box.env({ KB_RECALL_FAKE_SCRIPT: box.script(spec) }) });

test("hits: exit 0, status hit and hit lines; the backend comes from the trace; the dash-leading query is passed verbatim", async () => {
  const before = box.starts().length;
  const result = await search({ stdout: HIT_STDOUT([hitLine("101", "Hook order"), hitLine("102", "A\ttabbed title")]), stderr: TRACE, exit: 0 });
  assert.equal(result.outcome, "hits");
  if (result.outcome !== "hits") return;
  assert.equal(result.backend, "model:claude-code");
  assert.deepEqual(result.hits, [{ id: "101", title: "Hook order", evidence: "evidence-verified" },
    { id: "102", title: "A tabbed title", evidence: "evidence-verified" }]);
  assert.equal(result.trace, TRACE.trim());
  const start = box.starts().slice(before);
  assert.equal(start.length, 1, "exactly one broker start per search");
  assert.deepEqual(start[0]!.argv, ["search", "--space", "KB", "--query", QUERY, "--limit", "5"]);
});

test("issue #1028: a local trace labels the block backend=local, and the broker gets the recall marker", async () => {
  const before = box.starts().length;
  const local = "semantic-trace\tbackend=local\tmodel=bge-reranker-v2-m3\tmodel_sha256=f009aa6c6cf2\tengine=ort-1.31.1\tdevice=dml"
    + "\tfallback=none\tworker=reused\tcandidates=4\tpool_ms=3\tload_ms=4000\tmodel_ms=800\n";
  const result = await search({ stdout: HIT_STDOUT([hitLine("101", "Hook order")]), stderr: local, exit: 0 });
  assert.equal(result.outcome === "hits" && result.backend, "local");
  assert.equal(box.starts().slice(before)[0]!.context, "recall");
  const gpu = await search({ stdout: "status: unavailable\n", exit: 2,
    stderr: "semantic search did not run: local backend needs a GPU within the recall budget\n" });
  assert.equal(gpu.outcome === "unavailable" && gpu.reason, "semantic search did not run: local backend needs a GPU within the recall budget");
});

test("the Claude parser retains the input trace for local fallback reasons", async () => {
  for (const fallback of ["bench-slow", "bench-unavailable", "memory"]) {
    const trace = "semantic-trace\tbackend=local\tmodel=bge-reranker-v2-m3\tmodel_sha256=f009aa6c6cf2\tengine=ort-1.31.1"
      + `\tdevice=cpu\tfallback=${fallback}\tworker=reused\tcandidates=4\tpool_ms=3\tload_ms=0\tmodel_ms=800`;
    const result = await search({ stdout: HIT_STDOUT([hitLine("101", "Hook order")]), stderr: trace + "\n", exit: 0 });
    assert.equal(result.outcome, "hits");
    assert.equal(result.backend, "local");
    assert.equal(result.trace, trace);
  }
});

test("verified empty needs exit 1 and status no match; without a trace the backend is twg", async () => {
  assert.deepEqual(await search({ stdout: EMPTY_STDOUT, exit: 1 }), { outcome: "empty", backend: "twg", trace: null });
});

test("anything else is unavailable with a one-line reason", async () => {
  assert.deepEqual(await search({ stdout: "", exit: 1 }), { outcome: "unavailable", reason: "broker exited with code 1", trace: null });
  const crash = await search({ stdout: "status: hit\n", exit: 0 });
  assert.equal(crash.outcome, "unavailable", "status hit without a hit line is no hit");
  const failed = await search({
    stdout: "status: unavailable\n", exit: 2,
    stderr: `(node:1) ExperimentalWarning: x\n${TRACE}Nothing was searched, so nothing was found. This result is UNKNOWN, not zero.\nsecond line\n`,
  });
  assert.equal(failed.outcome, "unavailable");
  assert.equal(failed.outcome === "unavailable" && failed.reason, "Nothing was searched, so nothing was found. This result is UNKNOWN, not zero.");
});

test("a reason that repeats query text is replaced by the exit code", async () => {
  const leaked = await search({ stdout: "status: unavailable\n", exit: 2, stderr: `request failed for ${QUERY}\n` });
  assert.deepEqual(leaked, { outcome: "unavailable", reason: "broker exited with code 2", trace: null });
  assert.equal(failureReason(`x ${"y".repeat(300)}`, 2, "q").length, 160);
});

test("a missing broker, a missing space key or no time left: unavailable without a spawn", async () => {
  const before = box.starts().length;
  const empty = path.join(box.root, "empty-ws");
  fs.mkdirSync(empty, { recursive: true });
  assert.deepEqual(await search({}, 10_000, empty), { outcome: "unavailable", reason: "broker not installed", trace: null });
  assert.deepEqual(await search({}, 10_000, box.workspace, path.join(box.root, "absent.json")),
    { outcome: "unavailable", reason: "no space key configured", trace: null });
  assert.deepEqual(await search({}, 500), { outcome: "unavailable", reason: "no time left before the hook deadline", trace: null });
  assert.equal(box.starts().length, before);
});

test("past the budget the broker is killed and the result says timed out", async () => {
  const before = box.starts().length;
  const t0 = Date.now();
  const result = await search({ stdout: EMPTY_STDOUT, exit: 1, delayMs: 20_000 }, 1500);
  assert.ok(Date.now() - t0 < 8000, "the search returns soon after the budget");
  assert.deepEqual(result, { outcome: "unavailable", reason: "timed out after 2 s", trace: null });
  const pid = box.starts().slice(before)[0]!.pid;
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 100)); } catch { alive = false; }
  }
  assert.equal(alive, false, `broker pid ${pid} is gone`);
});

test("the budget: min(15 s, entry start + 30 s - 5 s - now); the entry start comes from the reader capability", () => {
  assert.equal(searchBudget(1000, 1000), SEARCH_CAP_MS);
  assert.equal(searchBudget(0, 15_000), 30_000 - SAFETY_MARGIN_MS - 15_000);
  assert.equal(searchBudget(0, 40_000), 0);
  assert.equal(entryStart({ mode: "reader", deadline: 1_000 + READER_WINDOW_MS }, 5), 1_000);
  assert.equal(entryStart(undefined, 5), 5);
  assert.equal(entryStart({ mode: "writer", deadline: 1 }, 5), 5);
});

test("READER_WINDOW_MS equals the entry's reader deadline", () => {
  const entry = fs.readFileSync(path.join(import.meta.dirname, "..", "..", "kherep", "hook-runtime", "entry.mts"), "utf8");
  assert.match(entry, /deadline: pretool \? CHILD_DEADLINE : START \+ 600_000/);
  assert.equal(READER_WINDOW_MS, 600_000);
});

test("releaseReader releases a reader once and tolerates a missing or broken capability", () => {
  let calls = 0;
  releaseReader({ mode: "reader", release: () => { calls++; } });
  releaseReader({ mode: "writer", release: () => { calls++; } });
  releaseReader(undefined);
  releaseReader({ mode: "reader", release: () => { throw new Error("x"); } });
  assert.equal(calls, 1);
});
