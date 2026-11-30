#!/usr/bin/env node
// Issue #1031. The recall log holds hash and length, never the query; the loop
// guard finds a rewrite within two minutes only; the SubagentStart delivery
// hands each start the oldest unclaimed block of its type, once (#1039).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { claimPending, PENDING_MS } from "./kb-recall-fallback.mts";
import { appendRecall, dispatchFile, LOOP_GUARD_MS, readLines, recallDir, recentRewrite, recordOf, saveDispatch, sessionName } from "./kb-recall-log.mts";

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kb-recall-log-test-")));
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const SESSION = "11111111-1111-4111-8111-111111111111";
const QUERY = "secret Example Corp question about hooks";

test("a record carries hash and length of the query, page ids and the trace, never query or title", () => {
  const record = recordOf("prompt", { outcome: "hits", backend: "twg", dropped: 1, trace: "semantic-trace\tbackend=twg",
    hits: [{ id: "101", title: "Example Corp page", evidence: "e" }] }, QUERY, 42.4, { prompt_id: "p-1", tool_use_id: 7 });
  appendRecall(HOME, SESSION, record);
  const raw = fs.readFileSync(path.join(recallDir(HOME), `${SESSION}.jsonl`), "utf8");
  assert.doesNotMatch(raw, /Example Corp|question/);
  const [line] = readLines<Record<string, unknown>>(path.join(recallDir(HOME), `${SESSION}.jsonl`));
  assert.equal(line!.query_chars, QUERY.length);
  assert.match(String(line!.query_sha256), /^[0-9a-f]{64}$/);
  assert.deepEqual([line!.outcome, line!.hits, line!.page_ids, line!.dropped, line!.ms, line!.prompt_id, line!.tool_use_id],
    ["hits", 1, ["101"], 1, 42, "p-1", null]);
  assert.equal(recordOf("prompt", { outcome: "hits", backend: "twg", dropped: 2, trace: null, hits: [] }, "q", 0).outcome, "skipped-privacy");
});

test("an odd session id becomes unknown.jsonl", () => {
  assert.equal(sessionName("../../etc"), "unknown");
  assert.equal(sessionName(SESSION), SESSION);
});

test("the loop guard finds the same query rewritten within two minutes, nothing older or unrewritten", () => {
  const now = 10_000_000;
  saveDispatch(HOME, SESSION, { ts: now - LOOP_GUARD_MS - 1, query_sha256: "old", tool_use_id: "t0", agent: "a", block: "B0", rewritten: true });
  saveDispatch(HOME, SESSION, { ts: now - 1000, query_sha256: "fresh", tool_use_id: "t1", agent: "a", block: "B1", rewritten: true });
  saveDispatch(HOME, SESSION, { ts: now - 1000, query_sha256: "pending", tool_use_id: "t2", agent: "a", block: "B2", rewritten: false });
  assert.equal(recentRewrite(HOME, SESSION, "fresh", now)?.block, "B1");
  assert.equal(recentRewrite(HOME, SESSION, "old", now), null);
  assert.equal(recentRewrite(HOME, SESSION, "pending", now), null);
  assert.equal(recentRewrite(HOME, "22222222-2222-4222-8222-222222222222", "fresh", now), null);
});

test("SubagentStart delivery: the oldest unclaimed block of the type, each once; stale or rewritten delivers nothing", () => {
  const session = "33333333-3333-4333-8333-333333333333";
  const now = 20_000_000;
  saveDispatch(HOME, session, { ts: now - 5000, query_sha256: "s", tool_use_id: "toolu_1", agent: "kherep-builder", block: "BLOCK-1", rewritten: false });
  saveDispatch(HOME, session, { ts: now - PENDING_MS - 1, query_sha256: "s", tool_use_id: "toolu_0", agent: "Explore", block: "STALE", rewritten: false });
  saveDispatch(HOME, session, { ts: now - 10, query_sha256: "s", tool_use_id: "toolu_r", agent: "Plan", block: "REWRITTEN", rewritten: true });
  const start = (agent: string) => claimPending({ session_id: session, agent_id: "agent-x", agent_type: agent }, HOME, now);
  assert.equal(start("kherep-builder"), "BLOCK-1");
  assert.equal(start("kherep-builder"), "", "claimed once");
  assert.equal(start("Explore"), "", "older than 60 s");
  assert.equal(start("Plan"), "", "a rewritten brief already carries its block");
  saveDispatch(HOME, session, { ts: now - 10, query_sha256: "b", tool_use_id: "toolu_3", agent: "Explore", block: "B", rewritten: false, started: now - 900 });
  saveDispatch(HOME, session, { ts: now - 20, query_sha256: "a", tool_use_id: "toolu_2", agent: "Explore", block: "A", rewritten: false, started: now - 1000 });
  saveDispatch(HOME, session, { ts: now - 10, query_sha256: "c", tool_use_id: "toolu_4", agent: "Explore", block: "C", rewritten: false });
  assert.deepEqual([start("Explore"), start("Explore"), start("Explore"), start("Explore")], ["A", "B", "C", ""],
    "by dispatch-hook start, a record without one by its ts");
  assert.equal(claimPending({ session_id: "../x", agent_type: "Explore" }, HOME, now), "");
  assert.ok(fs.existsSync(dispatchFile(HOME, session)));
});
