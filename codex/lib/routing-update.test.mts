import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { current, fixture, predecessor, snapshot } from "../install-routing.fixture.mts";
import { rollbackRouting, updateRouting } from "./routing-update.mts";

const BACKUP_DIR = /kherep-routing[\\/][0-9a-f-]{36}-[0-9a-f]{64}$/;

test("refuses an invalid mode, binding or relative Codex home before any read or write", t => {
  const f = fixture(t), before = snapshot(f.root);
  assert.throws(() => updateRouting({ ...f.options, mode: "write" as "apply" }), /^Error: invalid routing mode$/);
  for (const change of [{ platform: "aix" as NodeJS.Platform }, { exampleTarget: "no-session" }, { exampleTarget: 7 as unknown as string }]) {
    assert.throws(() => updateRouting({ ...f.options, ...change, mode: "check" }), /^Error: invalid public render binding$/, JSON.stringify(change));
  }
  assert.throws(() => updateRouting({ ...f.options, codexHome: "relative-home", mode: "check" }), /^Error: Codex home must be absolute$/);
  assert.throws(() => rollbackRouting({ codexHome: "relative-home", backupId: `${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}-${"0".repeat(64)}` }),
    /^Error: Codex home must be absolute$/);
  assert.deepEqual(snapshot(f.root), before);
});

test("refuses a pinned predecessor whose revision, content or digest does not verify", t => {
  const f = fixture(t), before = snapshot(f.root);
  const read = fs.readFileSync;
  const pinned = JSON.parse(String(read(path.join(import.meta.dirname, "../parity/routing-predecessor.json"), "utf8")));
  for (const change of [{ revision: "kherep@0000000000000000000000000000000000000000" }, { content: 7 }, { sha256: "0".repeat(64) }]) {
    const mocked = t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, options?: unknown) =>
      String(file).endsWith("routing-predecessor.json") ? JSON.stringify({ ...pinned, ...change }) : read(file, options as BufferEncoding));
    assert.throws(() => updateRouting({ ...f.options, mode: "check" }), /^Error: invalid routing predecessor source$/, JSON.stringify(change));
    mocked.mock.restore();
  }
  assert.deepEqual(snapshot(f.root), before);
});

test("an existing backup directory with the drawn identity refuses before the transaction", t => {
  const f = fixture(t), before = snapshot(f.root);
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) =>
    BACKUP_DIR.test(String(file)) ? lstat(f.home) : lstat(file, options));
  assert.throws(() => updateRouting({ ...f.options, mode: "apply" }), /^Error: routing backup already exists$/);
  assert.deepEqual(snapshot(f.root), before);
});

test("rollback refuses a receipt whose digests do not match the pinned sources", t => {
  for (const field of ["routingSourceSha256", "beforeSha256", "backupSha256", "afterSha256"]) {
    const f = fixture(t);
    const { backupId } = updateRouting({ ...f.options, mode: "apply" });
    const file = path.join(f.home, "backups/kherep-routing", backupId!, "receipt.json");
    const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
    receipt[field] = "0".repeat(64);
    fs.writeFileSync(file, JSON.stringify(receipt));
    assert.throws(() => rollbackRouting({ codexHome: f.home, backupId: backupId! }), /^Error: invalid routing receipt digests$/, field);
    assert.deepEqual(fs.readFileSync(f.target), current(), field);
  }
});

test("a failed rollback write restores the updated bytes and reports the write error", t => {
  const f = fixture(t);
  const { backupId } = updateRouting({ ...f.options, mode: "apply" });
  const write = fs.writeFileSync;
  let calls = 0;
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView) => {
    if (calls++ === 0) {
      write(file, "partial");
      throw new Error("synthetic write failure");
    }
    write(file, data);
  });
  assert.throws(() => rollbackRouting({ codexHome: f.home, backupId: backupId! }), /^Error: synthetic write failure$/);
  assert.equal(calls, 2);
  assert.deepEqual(fs.readFileSync(f.target), current());
  t.mock.restoreAll();
  assert.equal(rollbackRouting({ codexHome: f.home, backupId: backupId! }).status, "rolled-back");
  assert.deepEqual(fs.readFileSync(f.target), predecessor());
  f.assertProtected();
});
