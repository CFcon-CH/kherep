import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { nodePaths } from "./config.mts";
import { claimIdentityPublisher } from "./identity-publication-writer.mts";
import { pinIdentityStateRoot } from "./identity-state-path.mts";
import { writeJsonAtomic } from "./inbox.mts";
import { acquirePreparedServiceOwnerFile, type ServiceOwnerProbe } from "./service-drain.mts";

function fixture(t: test.TestContext) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "identity state - "));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const paths = nodePaths(path.join(scratch, "configured root Ω"));
  fs.mkdirSync(paths.dir, { recursive: true });
  return { scratch, paths };
}

test("an existing publisher refuses a replacement state directory before taking an owner lease", t => {
  const { scratch, paths } = fixture(t);
  const publisher = claimIdentityPublisher(paths);
  publisher.assertCurrent();
  fs.renameSync(paths.dir, path.join(scratch, "previous-state"));
  fs.mkdirSync(paths.dir);
  const sentinel = path.join(paths.dir, "fixture.txt");
  fs.writeFileSync(sentinel, "replacement");
  const rawOpen = fs.openSync;
  let opens = 0;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (typeof args[0] === "string" && path.relative(paths.dir, path.dirname(args[0])) === "") opens++;
    return rawOpen(...args);
  });
  assert.throws(() => publisher.release(), { message: "identity-local-state-invalid" });
  assert.equal(opens, 0);
  assert.deepEqual(fs.readdirSync(paths.dir), ["fixture.txt"]);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "replacement");
});

test("a configured ancestor alias keeps the fixed files under the physical state root", t => {
  const { scratch, paths } = fixture(t);
  const alias = path.join(scratch, "configured alias");
  try {
    fs.symlinkSync(path.dirname(paths.dir), alias, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      t.skip("native runner cannot create a synthetic junction");
      return;
    }
    throw error;
  }
  const redirected = nodePaths(alias);
  const root = pinIdentityStateRoot(redirected.dir);
  const publisher = claimIdentityPublisher(redirected);
  publisher.assertCurrent();
  writeJsonAtomic(root.file("projection", redirected.sessions), { generation: 2 }, { durable: true });
  assert.equal(fs.readFileSync(paths.sessions, "utf8"), '{\n  "generation": 2\n}\n');
  publisher.release();
  assert.deepEqual(fs.readdirSync(paths.dir), ["sessions.json"]);
});

test("the scoped write rejects an inconsistent path, missing relative root or a non-file target", t => {
  const { paths } = fixture(t);
  const root = pinIdentityStateRoot(paths.dir);
  const invalid = { message: "identity-local-state-invalid" };
  assert.throws(() => pinIdentityStateRoot("unqualified state"), invalid);
  assert.throws(() => root.file("projection", path.join(paths.dir, "other-session-fixture.json")), invalid);
  fs.mkdirSync(paths.sessions);
  assert.throws(() => writeJsonAtomic(root.file("projection"), {}, { durable: true }), invalid);
  assert.deepEqual(fs.readdirSync(paths.dir), ["sessions.json"]);
  assert.deepEqual(fs.readdirSync(paths.sessions), []);
});

test("a Windows retry rechecks the original root and cannot remove another directory's files", t => {
  const { scratch, paths } = fixture(t);
  const root = pinIdentityStateRoot(paths.dir);
  const target = root.file("projection", paths.sessions);
  const canonical = target.current();
  const previous = path.join(scratch, "previous-state");
  const rawRename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to !== canonical) return rawRename(from, to);
    attempts++;
    throw Object.assign(new Error("synthetic rename contention"), { code: "EPERM" });
  });
  assert.throws(() => writeJsonAtomic(target, { generation: 3 }, { durable: true, platform: "win32", sleep() {
    rawRename(paths.dir, previous);
    fs.mkdirSync(paths.dir);
    fs.writeFileSync(paths.sessions, "untouched");
  } }), { message: "identity-local-state-invalid" });
  assert.equal(attempts, 1);
  assert.deepEqual(fs.readdirSync(paths.dir), ["sessions.json"]);
  assert.equal(fs.readFileSync(paths.sessions, "utf8"), "untouched");
  assert.equal(fs.readdirSync(previous).length, 1, "the renamed-away root retains its uncertain temp");
});

test("a root replacement after rename prevents directory flush and reports uncertain durability", t => {
  const { scratch, paths } = fixture(t);
  const target = pinIdentityStateRoot(paths.dir).file("projection");
  const canonical = target.current();
  const previous = path.join(scratch, "previous-state");
  const rawRename = fs.renameSync;
  const rawOpen = fs.openSync;
  let directoryOpens = 0;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === path.dirname(canonical)) directoryOpens++;
    return rawOpen(...args);
  });
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rawRename(from, to);
    if (to === canonical) {
      rawRename(paths.dir, previous);
      fs.mkdirSync(paths.dir);
    }
  });
  assert.throws(() => writeJsonAtomic(target, { generation: 4 }, { durable: true }), { message: "identity-durability-unconfirmed" });
  assert.equal(directoryOpens, 0);
  assert.deepEqual(fs.readdirSync(paths.dir), []);
  assert.equal(fs.readFileSync(path.join(previous, "sessions.json"), "utf8"), '{\n  "generation": 4\n}\n');
});

test("the scoped prepared owner retains proven reclaim and matching release", t => {
  const { paths } = fixture(t);
  const root = pinIdentityStateRoot(paths.dir);
  const lease = root.file("owner");
  const current = { version: 1 as const, pid: 12, startedAt: "2026-11-01T00:00:00.000Z", owner: "fixture-owner" };
  const stale = { ...current, pid: 11 };
  const proof: ServiceOwnerProbe = { current: () => current, active: owner => owner.pid === current.pid };
  fs.writeFileSync(lease.current(), JSON.stringify(stale), { mode: 0o600 });
  const release = acquirePreparedServiceOwnerFile(lease, "fixture owner busy", proof);
  assert.deepEqual(JSON.parse(fs.readFileSync(lease.current(), "utf8")), current);
  release();
  assert.deepEqual(fs.readdirSync(paths.dir), []);
});
