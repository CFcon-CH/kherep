import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { classifyBusyHintLock, EMPTY_LOCK_STALE_MS, GATE_SUFFIX, withBusyHintLock } from "./busy-hint-lock.mts";

const NOW = 1_800_000_000_000;
const STARTED_AT = Math.round(Date.now() - process.uptime() * 1000);

function fixture(t: test.TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-busy-hint-lock-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, lock: path.join(directory, "owner.lock") };
}

const record = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, pid: 4242, startedAt: 1, token: crypto.randomUUID(), ...fields });

function emptyAt(file: string, mtimeMs: number): void {
  fs.writeFileSync(file, "");
  fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}

test("classify reads the record and judges its owner through the injected liveness probe", (t) => {
  const { lock } = fixture(t);
  fs.writeFileSync(lock, record());
  assert.equal(classifyBusyHintLock(lock, NOW, () => true), "live");
  assert.equal(classifyBusyHintLock(lock, NOW, () => false), "dead-owner");
  fs.writeFileSync(lock, record({ pid: process.pid }));
  assert.equal(classifyBusyHintLock(lock, NOW, () => true), "dead-owner", "own pid without a held lock is leaked");
});

test("classify judges an empty lock by its age and keeps a future mtime busy", (t) => {
  const { lock } = fixture(t);
  emptyAt(lock, NOW - EMPTY_LOCK_STALE_MS - 5_000);
  assert.equal(classifyBusyHintLock(lock, NOW, () => true), "empty-old");
  emptyAt(lock, NOW - 1_000);
  assert.equal(classifyBusyHintLock(lock, NOW, () => true), "live");
  emptyAt(lock, NOW + 60_000);
  assert.equal(classifyBusyHintLock(lock, NOW, () => true), "unverifiable");
});

test("classify fails closed on absent, oversized, foreign and malformed locks", (t) => {
  const { directory, lock } = fixture(t);
  assert.equal(classifyBusyHintLock(lock, NOW, () => true), "unverifiable", "absent");
  fs.mkdirSync(lock);
  assert.equal(classifyBusyHintLock(lock, NOW, () => true), "unverifiable", "directory");
  fs.rmdirSync(lock);
  fs.writeFileSync(lock, "x".repeat(600));
  assert.equal(classifyBusyHintLock(lock, NOW, () => true), "unverifiable", "oversized");
  const malformed = [
    "not json", "null", "[]", "{}", record({ version: 2 }), record({ pid: 0 }), record({ pid: 1.5 }),
    record({ startedAt: "x" }), record({ token: 7 }), record({ token: "not-a-uuid" }), record({ extra: true }),
  ];
  for (const raw of malformed) {
    fs.writeFileSync(lock, raw);
    assert.equal(classifyBusyHintLock(lock, NOW, () => true), "unverifiable", raw);
  }
  const target = path.join(directory, "target");
  fs.writeFileSync(target, record());
  fs.rmSync(lock);
  try { fs.symlinkSync(target, lock); } catch { return; } // symlinks may need privileges on Windows
  assert.equal(classifyBusyHintLock(lock, NOW, () => true), "unverifiable", "symlink");
});

test("the lock runs the body once, releases the path and holds the record of this process meanwhile", (t) => {
  const { lock } = fixture(t);
  const result = withBusyHintLock(lock, () => {
    const held = JSON.parse(fs.readFileSync(lock, "utf8"));
    assert.equal(held.pid, process.pid);
    assert.equal(classifyBusyHintLock(lock, Date.now(), () => true), "live", "held by this process");
    assert.equal(withBusyHintLock(lock, () => "inner"), "busy", "a re-entrant acquire is busy");
    return "done";
  });
  assert.equal(result, "done");
  assert.equal(fs.existsSync(lock), false);
});

test("a throwing body is failed and still releases the lock", (t) => {
  const { lock } = fixture(t);
  assert.equal(withBusyHintLock(lock, () => { throw new Error("boom"); }), "failed");
  assert.equal(fs.existsSync(lock), false);
});

test("release tolerates a removed lock and fails when the lock no longer carries the token", (t) => {
  const { lock } = fixture(t);
  assert.equal(withBusyHintLock(lock, () => { fs.rmSync(lock); return 1; }), 1);
  const foreign = record();
  assert.equal(withBusyHintLock(lock, () => { fs.writeFileSync(lock, foreign); return 2; }), "failed");
  assert.equal(fs.readFileSync(lock, "utf8"), foreign, "a lock of another token stays");
  fs.rmSync(lock);
  assert.equal(withBusyHintLock(lock, () => { fs.rmSync(lock); fs.mkdirSync(lock); return 3; }), "failed");
});

test("a create error other than contention is failed", (t) => {
  const { directory } = fixture(t);
  assert.equal(withBusyHintLock(path.join(directory, "missing", "owner.lock"), () => 1), "failed");
});

test("a live, fresh or unreadable lock stays busy", (t) => {
  const { lock } = fixture(t);
  fs.writeFileSync(lock, record({ pid: process.ppid }));
  assert.equal(withBusyHintLock(lock, () => 1), "busy", "live foreign owner");
  emptyAt(lock, Date.now());
  assert.equal(withBusyHintLock(lock, () => 1), "busy", "fresh empty lock");
  fs.writeFileSync(lock, "garbage");
  assert.equal(withBusyHintLock(lock, () => 1), "busy", "unverifiable record");
  fs.rmSync(lock);
  fs.mkdirSync(lock);
  assert.equal(withBusyHintLock(lock, () => 1), "busy", "lock path is a directory");
});

test("a lock leaked by this process is reclaimed under the gate", (t) => {
  const { directory, lock } = fixture(t);
  fs.writeFileSync(lock, record({ pid: process.pid, startedAt: STARTED_AT }));
  assert.equal(withBusyHintLock(lock, () => "reclaimed"), "reclaimed");
  assert.deepEqual(fs.readdirSync(directory), [], "no lock, gate or tombstone remains");
});

test("a lock whose recorded owner has exited is reclaimed", (t) => {
  const { lock } = fixture(t);
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(exited.status, 0);
  fs.writeFileSync(lock, record({ pid: exited.pid }));
  assert.equal(withBusyHintLock(lock, () => "gone"), "gone");
});

test("an empty lock older than the bound is reclaimed through the injected clock", (t) => {
  const { lock } = fixture(t);
  emptyAt(lock, Date.now());
  const clock = () => Date.now() + EMPTY_LOCK_STALE_MS + 5_000;
  assert.equal(withBusyHintLock(lock, () => "old", { clock }), "old");
  assert.equal(fs.existsSync(lock), false);
});

test("a stale lock stays busy while its reclaim gate is held", (t) => {
  const { lock } = fixture(t);
  fs.writeFileSync(lock, record({ pid: process.pid }));
  emptyAt(lock + GATE_SUFFIX, Date.now());
  assert.equal(withBusyHintLock(lock, () => 1), "busy");
  assert.equal(fs.existsSync(lock), true, "the stale lock is not taken without the gate");
});

test("a stale gate is reclaimed one level deeper and the gate chain stops at its depth", (t) => {
  const { directory, lock } = fixture(t);
  const gate = lock + GATE_SUFFIX;
  fs.writeFileSync(lock, record({ pid: process.pid }));
  fs.writeFileSync(gate, record({ pid: process.pid }));
  assert.equal(withBusyHintLock(lock, () => "deep"), "deep");
  assert.deepEqual(fs.readdirSync(directory), []);
  fs.writeFileSync(lock, record({ pid: process.pid }));
  fs.writeFileSync(gate, record({ pid: process.pid }));
  fs.writeFileSync(gate + GATE_SUFFIX, record({ pid: process.pid }));
  assert.equal(withBusyHintLock(lock, () => 1), "busy", "no reclaim beyond the gate depth");
});

test("a replacement introduced after stale inspection keeps its owner record", (t) => {
  const { directory, lock } = fixture(t);
  emptyAt(lock, NOW - EMPTY_LOCK_STALE_MS - 5_000);
  const replacement = record({ pid: process.pid, startedAt: STARTED_AT });
  let reads = 0;
  let entered = false;
  const result = withBusyHintLock(lock, () => { entered = true; }, {
    clock: () => {
      if (++reads === 2) fs.writeFileSync(lock, replacement);
      return NOW;
    },
  });
  assert.equal(reads, 2);
  assert.equal(result, "busy");
  assert.equal(entered, false);
  assert.equal(fs.readFileSync(lock, "utf8"), replacement);
  assert.deepEqual(fs.readdirSync(directory), [path.basename(lock)]);
});

test("a stale lock released before the second read lets the contender become owner once", (t) => {
  const { directory, lock } = fixture(t);
  emptyAt(lock, NOW - EMPTY_LOCK_STALE_MS - 5_000);
  let reads = 0;
  let entered = 0;
  const result = withBusyHintLock(lock, () => {
    entered++;
    const owner = JSON.parse(fs.readFileSync(lock, "utf8"));
    assert.equal(owner.pid, process.pid);
    return owner.token;
  }, { clock: () => {
    if (++reads === 1) fs.unlinkSync(lock);
    return NOW;
  } });
  assert.equal(reads, 1);
  assert.equal(entered, 1);
  assert.match(result, /^[0-9a-f-]{36}$/);
  assert.deepEqual(fs.readdirSync(directory), []);
});
