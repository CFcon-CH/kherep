import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { RECORD_LOCK_POLL_MS, RECORD_LOCK_STALE_MS, recordLockFile, withRecordLock } from "./inbox-record-lock.mts";

const ID = "00000000-0000-4000-8000-0000000000a1";
const NOW = Date.UTC(2026, 9, 21);
const stale = JSON.stringify({ pid: 1, at: new Date(NOW - RECORD_LOCK_STALE_MS - 1).toISOString() });
const fault = (code: string): NodeJS.ErrnoException => Object.assign(new Error("synthetic lock " + code), { code });

function fixture(t: TestContext, onSleep: (lock: string) => void = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-lock-faults-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = recordLockFile(dir, ID);
  const sleeps: number[] = [];
  let clock = NOW;
  const deps = { now: () => clock, sleep: (ms: number) => {
    sleeps.push(ms);
    clock += ms;
    onSleep(lock);
  } };
  const acquire = <T,>(body: () => T): T => withRecordLock(dir, ID, body, deps);
  return { dir, lock, sleeps, acquire };
}

test("a readable lock with no timestamp uses its stale file time", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.lock, '{"pid":1}');
  const old = new Date(NOW - RECORD_LOCK_STALE_MS - 60_000);
  fs.utimesSync(f.lock, old, old);

  assert.equal(f.acquire(() => JSON.parse(fs.readFileSync(f.lock, "utf8")).at), new Date(NOW).toISOString());
  assert.deepEqual(f.sleeps, []);
  assert.deepEqual(fs.readdirSync(f.dir), []);
});

test("an unrelated lock stat error propagates without mutating the holder's file", (t) => {
  const f = fixture(t);
  const partial = '{"pid":1}';
  fs.writeFileSync(f.lock, partial);
  const error = fault("EIO");
  const stat = fs.statSync;
  t.mock.method(fs, "statSync", ((...args: Parameters<typeof stat>) => {
    if (args[0] === f.lock) throw error;
    return stat(...args);
  }) as typeof stat);

  assert.throws(() => f.acquire(() => assert.fail("must not enter the held record")), (err) => err === error);
  assert.deepEqual(f.sleeps, []);
  assert.equal(fs.readFileSync(f.lock, "utf8"), partial);
  assert.deepEqual(fs.readdirSync(f.dir), [path.basename(f.lock)]);
});

test("a temporarily unreadable held lock waits for the other holder to release", (t) => {
  const f = fixture(t, fs.unlinkSync);
  const fresh = JSON.stringify({ pid: 1, at: new Date(NOW).toISOString() });
  fs.writeFileSync(f.lock, fresh);
  const read = fs.readFileSync;
  let readBlocked = false;
  t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => {
    if (args[0] === f.lock && !readBlocked) {
      readBlocked = true;
      throw fault("EBUSY");
    }
    return read(...args);
  }) as typeof read);

  assert.equal(f.acquire(() => JSON.parse(fs.readFileSync(f.lock, "utf8")).at), new Date(NOW + RECORD_LOCK_POLL_MS).toISOString());
  assert.equal(readBlocked, true);
  assert.deepEqual(f.sleeps, [RECORD_LOCK_POLL_MS]);
  assert.deepEqual(fs.readdirSync(f.dir), []);
});

for (const [name, code] of [["a competing release", "ENOENT"], ["a held file", "EBUSY"], ["an I/O error", "EIO"]] as const) {
  test("moving a stale lock aside distinguishes " + name, (t) => {
    const f = fixture(t, (lock) => {
      assert.equal(code, "EBUSY");
      assert.equal(fs.readFileSync(lock, "utf8"), stale);
      fs.unlinkSync(lock);
    });
    fs.writeFileSync(f.lock, stale);
    const error = fault(code);
    const rename = fs.renameSync;
    let attempts = 0;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (from !== f.lock) return rename(from, to);
      attempts++;
      if (code === "ENOENT") fs.unlinkSync(f.lock);
      throw error;
    });

    if (code === "EIO") {
      assert.throws(() => f.acquire(() => assert.fail("must not enter after I/O failure")), (err) => err === error);
      assert.equal(fs.readFileSync(f.lock, "utf8"), stale);
      assert.deepEqual(fs.readdirSync(f.dir), [path.basename(f.lock)]);
    } else {
      assert.equal(f.acquire(() => JSON.parse(fs.readFileSync(f.lock, "utf8")).pid), process.pid);
      assert.deepEqual(fs.readdirSync(f.dir), []);
    }
    assert.equal(attempts, 1);
    assert.deepEqual(f.sleeps, code === "EBUSY" ? [RECORD_LOCK_POLL_MS] : []);
  });
}

test("a stale copy removed after the move is not restored as a lock", (t) => {
  const f = fixture(t, (lock) => {
    assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(fs.readdirSync(path.dirname(lock)), []);
  });
  fs.writeFileSync(f.lock, stale);
  const rename = fs.renameSync;
  let moved = false;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (from === f.lock) {
      moved = true;
      assert.equal(path.dirname(String(to)), f.dir);
      assert.ok(path.basename(String(to)).startsWith(path.basename(f.lock) + "."));
      fs.unlinkSync(to);
    }
  });

  assert.equal(f.acquire(() => JSON.parse(fs.readFileSync(f.lock, "utf8")).at), new Date(NOW + RECORD_LOCK_POLL_MS).toISOString());
  assert.equal(moved, true);
  assert.deepEqual(f.sleeps, [RECORD_LOCK_POLL_MS]);
  assert.deepEqual(fs.readdirSync(f.dir), []);
});

test("releasing a lock that disappeared during the body leaves the result intact", (t) => {
  const f = fixture(t);
  assert.equal(f.acquire(() => { fs.unlinkSync(f.lock); return "written"; }), "written");
  assert.deepEqual(fs.readdirSync(f.dir), []);
});

for (const [name, code] of [["a held file", "EBUSY"], ["an I/O error", "EIO"]] as const) {
  test("releasing a lock distinguishes " + name, (t) => {
    const f = fixture(t);
    const error = fault(code);
    const unlink = fs.unlinkSync;
    let attempts = 0;
    t.mock.method(fs, "unlinkSync", (file: fs.PathLike) => {
      if (file !== f.lock) return unlink(file);
      attempts++;
      throw error;
    });
    let held: string | undefined;
    const work = (): string => {
      held = fs.readFileSync(f.lock, "utf8");
      return "written";
    };

    if (code === "EBUSY") assert.equal(f.acquire(work), "written");
    else assert.throws(() => f.acquire(work), (err) => err === error);

    assert.equal(attempts, 1);
    assert.ok(held);
    assert.equal(fs.readFileSync(f.lock, "utf8"), held);
    assert.deepEqual(fs.readdirSync(f.dir), [path.basename(f.lock)]);
  });
}
