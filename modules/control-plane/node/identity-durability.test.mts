import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { writeJsonAtomic } from "./inbox.mts";

for (const failure of [null, "write", "sync", "close", "rename", "parent-open", "parent-sync", "windows-parent-sync", "windows-file-sync"] as const) {
  test("durable replacement: " + (failure ?? "ordered success"), t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-durable-state-"));
    t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
    const file = path.join(dir, "state.json"), old = '{"generation":4}\n', next = { generation: 5, label: "synthetic-" + String.fromCodePoint(0x3a9, 0x1f9ea) };
    fs.writeFileSync(file, old);
    const order: string[] = [];
    const error = Object.assign(new Error("synthetic I/O failure"), { code: failure?.startsWith("windows") ? "EPERM" : "EIO" });
    const platform = failure?.startsWith("windows") ? "win32" : "linux";
    const raw = { open: fs.openSync, write: fs.writeFileSync, sync: fs.fsyncSync, close: fs.closeSync, rename: fs.renameSync };
    let parent = -1;
    t.mock.method(fs, "openSync", (entry: fs.PathLike, flags: string, mode?: number) => {
      if (entry === dir) {
        order.push("parent-open");
        if (failure === "parent-open") throw error;
        // The injected directory FD is only used for the sync/order assertion.
        parent = raw.open(file, flags, mode);
        return parent;
      }
      assert.equal(flags, "wx");
      assert.equal(mode, 0o600);
      assert.equal(path.dirname(String(entry)), dir);
      order.push("open");
      return raw.open(entry, flags, mode);
    });
    t.mock.method(fs, "writeFileSync", (entry: number, ...args: [string, BufferEncoding]) => {
      assert.equal(typeof entry, "number");
      order.push("write");
      if (failure === "write") throw error;
      raw.write(entry, ...args);
    });
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      const stage = fd === parent ? "parent-sync" : "sync";
      order.push(stage);
      if (failure === stage || failure === "windows-parent-sync" && stage === "parent-sync"
        || failure === "windows-file-sync" && stage === "sync") throw error;
      if (fd !== parent) raw.sync(fd);
    });
    t.mock.method(fs, "closeSync", (fd: number) => {
      const stage = fd === parent ? "parent-close" : "close";
      order.push(stage);
      raw.close(fd);
      if (failure === stage) throw error;
    });
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      order.push("rename");
      assert.equal(to, file);
      assert.deepEqual(JSON.parse(fs.readFileSync(from, "utf8")), next);
      if (failure === "rename") throw error;
      raw.rename(from, to);
    });

    const durable = { platform: platform as NodeJS.Platform, durable: true as const, sleep: () => {} };
    const sequence = ["open", "write", "sync", "close", "rename", "parent-open", "parent-sync", "parent-close"];
    if (failure === null || failure === "windows-parent-sync") {
      writeJsonAtomic(file, next, durable);
      assert.deepEqual(order, sequence);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), next);
    } else if (failure === "parent-open" || failure === "parent-sync") {
      assert.throws(() => writeJsonAtomic(file, next, durable), { message: "identity-durability-unconfirmed" });
      assert.deepEqual(order, failure === "parent-open" ? sequence.slice(0, 6) : sequence);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), next);
    } else {
      assert.throws(() => writeJsonAtomic(file, next, durable), actual => actual === error);
      assert.deepEqual(order, failure === "rename" ? sequence.slice(0, 5)
        : failure === "write" ? ["open", "write", "close"] : sequence.slice(0, 4));
      assert.equal(fs.readFileSync(file, "utf8"), old);
    }
    assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
  });
}
