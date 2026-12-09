// The real replay and repair paths refuse an unreadable target before changing it.
// Faults are one-shot and match only the synthetic target's measurement.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test, type TestContext } from "node:test";

import { openDatabase } from "../kherep/hook-runtime/coordinator-db.mts";
import { pendingIntent, recordIntent, sha256 } from "../kherep/hook-runtime/coordinator-intent.mts";
import type { WriterCapability } from "../kherep/hook-runtime/coordinator.mts";
import { replay } from "../kherep/hook-runtime/replay-pending.mts";
import { heldWriter } from "./hook-runtime-fault-fixture.mts";
import { cleanup, database, runtimeHome, type Home } from "./hook-runtime-fixture.mts";

after(cleanup);
const ORIGINAL = Buffer.from("original contents\n");
const REPLACEMENT = Buffer.from("confirmed replacement contents\n");
const DESIRED = Buffer.from("recorded repair contents\n");
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

function identity(file: string) {
  const { dev, ino } = fs.statSync(file, { bigint: true });
  return { dev, ino };
}

async function pending(home: Home) {
  const opened = await openDatabase(home.hooks, { existing: true });
  try { return pendingIntent(opened); } finally { opened.conn.close(); }
}

async function replacement() {
  const home = runtimeHome("replay-io-");
  const rel = "nested/guard.mts";
  const file = path.join(home.hooks, ...rel.split("/"));
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, ORIGINAL);
  const retained = path.join(home.root, "original.mts");
  const opened = await database(home);
  let intent;
  try {
    opened.conn.exec("BEGIN EXCLUSIVE");
    intent = recordIntent(opened, rel, Uint8Array.from(DESIRED));
    opened.conn.exec("COMMIT");
  } finally { opened.conn.close(); }

  fs.renameSync(file, retained);
  fs.writeFileSync(file, REPLACEMENT, { flag: "wx" });
  const current = identity(file);
  assert.deepEqual(identity(retained), intent.target);
  assert.notDeepEqual(current, intent.target, "the replay must rebind to a different inode");
  assert.deepEqual(await pending(home), intent);
  const args = {
    hooksRoot: home.hooks, intent: intent.intent, desiredSha: intent.sha,
    currentDev: String(current.dev), currentIno: String(current.ino), currentSha: sha256(REPLACEMENT),
  };
  return { home, rel, file, retained, current, intent, args };
}

type IoMethod = "openSync" | "readFileSync" | "lstatSync" | "realpathSync";
function failOnce(t: TestContext, method: IoMethod, match: (arg: unknown, option: unknown) => boolean, code: "EACCES" | "EIO") {
  const original = fs[method];
  let failures = 0;
  const mock = t.mock.method(fs, method, (...args: unknown[]) => {
    if (failures === 0 && match(args[0], args[1])) {
      failures++;
      throw Object.assign(new Error("synthetic replay I/O failure"), { code });
    }
    return Reflect.apply(original, fs, args);
  });
  return { failures: () => failures, restore: () => mock.mock.restore() };
}

const cases = [
  { method: "openSync", code: "EACCES", reason: "target-unreadable" },
  { method: "readFileSync", code: "EIO", reason: "target-unreadable" },
  { method: "lstatSync", code: "EIO", reason: "target-unreadable" },
  { method: "realpathSync", code: "EIO", reason: "parent-moved" },
] as const;

for (const { method, code, reason } of cases) {
  test(`a pre-rebind ${method} ${code} preserves the replacement and pending intent`, async (t) => {
    const { home, file, rel, retained, current, intent, args } = await replacement();
    const open = fs.openSync;
    const close = fs.closeSync;
    let descriptor: number | undefined;
    let closed = 0;
    // Only the read failure lets the real read-only target open succeed first.
    const openWatch = method === "readFileSync" ? t.mock.method(fs, "openSync", (...params: Parameters<typeof open>) => {
      const fd = open(...params);
      if (params[0] === file && params[1] === READ_FLAGS) descriptor = fd;
      return fd;
    }) : undefined;
    const closeWatch = method === "readFileSync" ? t.mock.method(fs, "closeSync", (fd: number) => {
      close(fd);
      if (fd === descriptor) closed++;
    }) : undefined;
    const fault = failOnce(t, method, (arg, flags) => {
      if (method === "readFileSync") return descriptor !== undefined && arg === descriptor;
      if (method === "realpathSync") return arg === path.dirname(file);
      return arg === file && (method !== "openSync" || flags === READ_FLAGS);
    }, code);

    let rebound = 0;
    try {
      assert.deepEqual(await replay(args, { afterRebind() { rebound++; } }), { ok: false, code: reason, lines: [] });
    } finally {
      fault.restore();
      closeWatch?.mock.restore();
      openWatch?.mock.restore();
    }
    assert.equal(fault.failures(), 1);
    assert.equal(rebound, 0, "the pending row was never rebound");
    if (method === "readFileSync") {
      assert.equal(typeof descriptor, "number", "the rejected read used a real target descriptor");
      assert.equal(closed, 1, "the descriptor was closed after the failed read");
    }
    assert.deepEqual(await pending(home), intent);
    assert.deepEqual(identity(file), current);
    assert.deepEqual(fs.readFileSync(file), REPLACEMENT);
    assert.deepEqual(identity(retained), intent.target);
    assert.deepEqual(fs.readFileSync(retained), ORIGINAL);

    assert.deepEqual(await replay(args), { ok: true, code: "replayed", lines: [`target=${rel}`, `sha=${intent.sha}`] });
    assert.equal(await pending(home), null);
    assert.deepEqual(identity(file), current);
    assert.deepEqual(fs.readFileSync(file), DESIRED);
    assert.deepEqual(identity(retained), intent.target);
    assert.deepEqual(fs.readFileSync(retained), ORIGINAL);
  });
}

test("a held writer cannot record a repair without measuring the original bytes", async (t) => {
  const { home, guards: [file], hold: integrityHold } = await heldWriter();
  // heldWriter returns the runtime capability through the integrity runner's narrower view.
  const hold = integrityHold as WriterCapability;
  assert.ok(file);
  fs.writeFileSync(file, ORIGINAL);
  const before = identity(file);
  try {
    const fault = failOnce(t, "readFileSync", (arg) => arg === file, "EIO");
    let prepared = 0;
    try {
      assert.deepEqual(await hold.repair("guard.mts", DESIRED, { afterPrepare() { prepared++; } }), {
        proven: false, why: "the repair could not be recorded (pending-invalid)",
      });
    } finally { fault.restore(); }
    assert.equal(fault.failures(), 1);
    assert.equal(prepared, 0);
    assert.equal(hold.holding(), true);
    assert.deepEqual(identity(file), before);
    assert.deepEqual(fs.readFileSync(file), ORIGINAL);
    hold.end();
    assert.equal(await pending(home), null);
    assert.equal(await hold.begin(), "");
    assert.deepEqual(await hold.repair("guard.mts", DESIRED), { proven: true, sha: sha256(DESIRED) });
  } finally { hold.end(); }
  assert.equal(await pending(home), null);
  assert.deepEqual(identity(file), before);
  assert.deepEqual(fs.readFileSync(file), DESIRED);
});
