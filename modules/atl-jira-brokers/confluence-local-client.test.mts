// The broker side of the local ranker worker (issue #1028): what happens under
// the lock when another starter won, when memory or the launch refuses, when
// the deadline passes, and which recorded pid is ended before a new start.
// Scripted workers on real local channels in temp directories; process.kill is
// mocked wherever the default liveness check or kill would reach a real pid.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { connectWorker, KILL_WINDOW_MS, type WorkerDeps } from "./confluence-local-client.mts";
import { newChannel, newSecret, prepareRunDir, UNTRUSTED, writeRecord, type WorkerRecord } from "./confluence-local-channel.mts";
import { LOCK_FILE } from "./confluence-local-lock.mts";
import { scriptedWorker } from "./local-ranker.fixture.mts";

function home(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-lw-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function worker(t: test.TestContext, dir: string, untrusted = false) {
  const scripted = await scriptedWorker(dir, () => ({ ok: true }), { untrusted });
  t.after(scripted.close);
  return scripted;
}

const soon = () => Date.now() + 10_000;

test("memory refused before the start, or a launch that throws, start nothing", async (t) => {
  const dir = home(t);
  let launched = 0;
  const launch = async () => { launched++; };
  assert.deepEqual(await connectWorker(dir, "cpu", soon(), { launch }, {}, () => "not enough free memory"), { error: "not enough free memory" });
  assert.equal(launched, 0);
  assert.deepEqual(await connectWorker(dir, "cpu", soon(), { launch: async () => { throw new Error("synthetic spawn failure"); } }),
    { error: "the local ranker worker did not start" });
});

test("a started worker that cannot prove the secret fails closed; one that never answers is late", async (t) => {
  const dir = home(t);
  const squatter = await worker(t, dir, true);
  assert.deepEqual(await connectWorker(dir, "cpu", soon(), { launch: async () => { await squatter.write(); } }), { error: UNTRUSTED });
  assert.deepEqual(await connectWorker(dir, "cpu", soon(), { launch: async () => { assert.fail("no start beside an untrusted peer"); } }),
    { error: UNTRUSTED }, "the squatter's record is now found before the lock");
  const quiet = home(t);
  let clock = 1_000;
  const deps: WorkerDeps = { launch: async () => {}, now: () => clock, sleep: async (ms) => { clock += ms; } };
  assert.deepEqual(await connectWorker(quiet, "cpu", 1_120, deps), { late: "while the worker started" });
});

// The lock is held by a live pid; the waiter's sleep hands it over and, at the
// same moment, the winner's record appears.
async function afterWaiting(t: test.TestContext, untrusted: boolean) {
  const dir = home(t);
  const winner = await worker(t, dir, untrusted);
  writeFileSync(path.join(dir, LOCK_FILE), JSON.stringify({ pid: 4242, at: Date.now(), token: "winner" }));
  let launched = 0;
  const result = await connectWorker(dir, "cpu", soon(), { launch: async () => { launched++; } }, {
    alive: () => true,
    sleep: async () => { rmSync(path.join(dir, LOCK_FILE)); await winner.write(); },
  });
  return { result, launched };
}

test("a starter that waited for the lock reuses the winner's worker, or fails closed on an untrusted one", async (t) => {
  const reused = await afterWaiting(t, false);
  assert.ok("record" in reused.result && reused.result.started === false && reused.result.startMs === 0);
  assert.equal(reused.launched, 0);
  const squatted = await afterWaiting(t, true);
  assert.deepEqual(squatted.result, { error: UNTRUSTED });
  assert.equal(squatted.launched, 0);
});

test("a warm worker is reused at once; a slow start is polled with the default pause", async (t) => {
  const dir = home(t);
  const warm = await worker(t, dir);
  await warm.write();
  const reused = await connectWorker(dir, "cpu", soon(), { launch: async () => { assert.fail("a warm worker is not started again"); } });
  assert.ok("record" in reused && reused.started === false && reused.record.channel === warm.record.channel);
  const cold = home(t);
  const slow = await worker(t, cold);
  const started = await connectWorker(cold, "cpu", soon(), { launch: async () => { setTimeout(() => { void slow.write(); }, 30); } });
  assert.ok("record" in started && started.started === true);
});

test("a lock held past the deadline is busy", async (t) => {
  const dir = home(t);
  writeFileSync(path.join(dir, LOCK_FILE), JSON.stringify({ pid: 4242, at: Date.now(), token: "other" }));
  const launch = async () => { assert.fail("no start while another starter holds the lock"); };
  assert.deepEqual(await connectWorker(dir, "cpu", Date.now() - 1, { launch }, { alive: () => true }), { error: "the local ranker is busy" });
});

// A dead worker's record is replaced; whether its pid is ended first depends
// on the record and on the liveness check.
async function replace(t: test.TestContext, stale: Partial<WorkerRecord> | null, deps: WorkerDeps = {}) {
  const dir = home(t);
  const fresh = await worker(t, dir);
  await prepareRunDir(dir);
  if (stale) await writeRecord(dir, { pid: 4242, channel: newChannel(dir), secret: newSecret(), startedAt: Date.now(), beat: Date.now(), ...stale });
  const result = await connectWorker(dir, "cpu", soon(), { launch: async () => { await fresh.write(); }, ...deps });
  assert.ok("record" in result && result.started === true, JSON.stringify(result));
  return result;
}

test("only a recently alive pid of another process is ended before a new start", async (t) => {
  const killed: number[] = [];
  const deps: WorkerDeps = { alive: () => true, kill: (pid) => { killed.push(pid); } };
  await replace(t, null, deps);
  await replace(t, { pid: process.pid }, deps);
  await replace(t, { beat: Date.now() - KILL_WINDOW_MS - 1_000 }, deps);
  await replace(t, { beat: 0, startedAt: 0 }, deps);
  await replace(t, {}, { ...deps, alive: () => false });
  assert.deepEqual(killed, [], "none of these was ended");
  await replace(t, { pid: 4343, beat: 0 }, deps);
  assert.deepEqual(killed, [4343], "a record without a beat falls back to its start time");
  await replace(t, {}, { alive: () => true, kill: () => { throw new Error("synthetic: gone since the check"); } });
});

test("the default liveness check and kill: signal 0 decides, EPERM counts as alive", async (t) => {
  const signals: [number, string | number | undefined][] = [];
  let probe: () => void = () => {};
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    signals.push([pid, signal]);
    if (signal === 0) probe();
    return true;
  });
  await replace(t, { pid: 5001 });
  probe = () => { throw Object.assign(new Error("synthetic"), { code: "EPERM" }); };
  await replace(t, { pid: 5002 });
  probe = () => { throw Object.assign(new Error("synthetic"), { code: "ESRCH" }); };
  await replace(t, { pid: 5003 });
  const own = signals.filter(([pid]) => pid >= 5001 && pid <= 5003);
  assert.deepEqual(own, [[5001, 0], [5001, undefined], [5002, 0], [5002, undefined], [5003, 0]]);
});
