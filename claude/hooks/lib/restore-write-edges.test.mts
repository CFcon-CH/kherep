#!/usr/bin/env node
// Issue #1116: restore-write.mts when the operating system answers with an error at one
// step. Each case fails exactly one fs call through t.mock.method (the default fs object is
// the one restore-write.mts calls), in its own mkdtemp tree, and checks that the refusal
// names the step and its code and that nothing beyond the target was written. The Windows
// file-id refusal runs on every platform with process.platform read as win32.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { writeExact } from "./restore-write.mts";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "restore-write-edges-")));
const WANTED = Buffer.from("export const restored = 1;\n");
const OLD = "export const old = 1;\n";
let seq = 0;
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function box(): { hooks: string; lib: string } {
  const hooks = path.join(TMP, `case-${++seq}`, "hooks");
  fs.mkdirSync(path.join(hooks, "lib"), { recursive: true });
  return { hooks, lib: path.join(hooks, "lib") };
}
const fault = (code?: string) => Object.assign(new Error(`edge ${code}`), code ? { code } : {});
// Fails fs[method] with code while its first argument passes match; other calls go through.
function failOn(t: TestContext, method: "lstatSync" | "statSync" | "openSync" | "linkSync" | "unlinkSync" | "realpathSync",
  match: (p: string) => boolean, code?: string): void {
  const real = fs[method] as (...args: unknown[]) => unknown;
  t.mock.method(fs, method, (...args: unknown[]) => {
    if (match(String(args[0]))) throw fault(code);
    return Reflect.apply(real, fs, args);
  });
}
const tmpLeft = (dir: string): string[] =>
  (fs.readdirSync(dir, { recursive: true }) as string[]).filter((name) => name.endsWith(".kherep-tmp"));

test("without a hooks directory yet, the directories are created and the file is published", () => {
  const hooks = path.join(TMP, `case-${++seq}`, "hooks");
  const file = path.join(hooks, "lib", "dep.mts");
  assert.equal(writeExact(file, WANTED, hooks), "");
  assert.deepEqual(fs.readFileSync(file), WANTED);
  assert.deepEqual(tmpLeft(hooks), []);
});

test("a realpath that fails is a refusal with its code, or unknown without one", (t) => {
  const b = box();
  failOn(t, "realpathSync", () => true);
  assert.equal(writeExact(path.join(b.lib, "dep.mts"), WANTED, b.hooks), "realpath failed (unknown)");
  assert.equal(fs.existsSync(path.join(b.lib, "dep.mts")), false);
});

test("an anchor that turns bad between the lstat and the open writes nothing", (t) => {
  const b = box();
  const file = path.join(b.lib, "dep.mts");
  fs.writeFileSync(file, OLD);
  const refusal = writeExact(file, WANTED, b.hooks, { beforeOpen: () => failOn(t, "realpathSync", () => true, "EACCES") });
  assert.equal(refusal, "realpath failed (EACCES)");
  assert.equal(fs.readFileSync(file, "utf8"), OLD);
});

test("an lstat that fails with anything but ENOENT is a refusal", (t) => {
  const b = box();
  const file = path.join(b.lib, "dep.mts");
  failOn(t, "lstatSync", (p) => p === file, "EACCES");
  assert.equal(writeExact(file, WANTED, b.hooks), "target lstat failed (EACCES)");
});

test("an absent target whose directories cannot be measured, or whose file cannot be created, stays absent", (t) => {
  const b = box();
  const file = path.join(b.lib, "dep.mts");
  const stat = t.mock.method(fs, "statSync", () => { throw fault("EACCES"); });
  assert.equal(writeExact(file, WANTED, b.hooks), "open failed (EACCES); nothing was written");
  stat.mock.restore();
  failOn(t, "openSync", (p) => p.endsWith(".kherep-tmp"), "EMFILE");
  assert.equal(writeExact(file, WANTED, b.hooks), "open failed (EMFILE); nothing was written");
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(tmpLeft(b.hooks), []);
});

test("a final link that fails is refused, as appeared for EEXIST; the staging file is dropped", (t) => {
  for (const [code, why] of [["EXDEV", "publication failed (EXDEV); the target stays absent"],
    ["EEXIST", "target appeared before the publication; refusing to replace it"]]) {
    const b = box();
    const file = path.join(b.hooks, "top.mts");
    const link = t.mock.method(fs, "linkSync", () => { throw fault(code); });
    assert.equal(writeExact(file, WANTED, b.hooks), why);
    link.mock.restore();
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(tmpLeft(b.hooks), []);
  }
});

test("a hooks directory that cannot be measured before the link refuses the publication", (t) => {
  const b = box();
  const file = path.join(b.lib, "dep.mts");
  const refusal = writeExact(file, WANTED, b.hooks, { beforeLink: () => failOn(t, "statSync", () => true, "EIO") });
  assert.equal(refusal, "staging file or hooks directory changed before the publication; refusing to publish");
  assert.equal(fs.existsSync(file), false);
});

test("a temporary name that cannot be removed after a refused write is left, never retried by name", (t) => {
  const b = box();
  const file = path.join(b.hooks, "top.mts");
  failOn(t, "unlinkSync", (p) => p.endsWith(".kherep-tmp"), "EBUSY");
  const refusal = writeExact(file, WANTED, b.hooks, { writeChunk: () => 0 });
  assert.equal(refusal, "write failed (ENOPROGRESS); the target was not touched");
  assert.equal(fs.existsSync(file), false);
  assert.equal(tmpLeft(b.hooks).length, 1);
});

test("an existing target: a write without progress fails, a close that fails does not undo the write", (t) => {
  const b = box();
  const file = path.join(b.lib, "dep.mts");
  fs.writeFileSync(file, OLD);
  assert.equal(writeExact(file, WANTED, b.hooks, { writeChunk: () => 0 }), "write failed (ENOPROGRESS)");
  const realClose = fs.closeSync;
  const left: number[] = [];
  const close = t.mock.method(fs, "closeSync", (fd: number) => { left.push(fd); throw fault("EIO"); });
  assert.equal(writeExact(file, WANTED, b.hooks), "");
  close.mock.restore();
  left.forEach((fd) => realClose(fd));
  assert.deepEqual(fs.readFileSync(file), WANTED);
});

test("on Windows a volume without file ids proves nothing; a half id is compared as usual", (t) => {
  const b = box();
  const file = path.join(b.lib, "dep.mts");
  fs.writeFileSync(file, OLD);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  const realFstat = fs.fstatSync;
  for (const [dev, ino, why] of [[0n, 0n, "the volume reports no file id, so the target's identity cannot be proven; refusing to write"],
    [0n, 7n, "target changed between check and open; refusing to write through it"]] as const) {
    const fstat = t.mock.method(fs, "fstatSync", (fd: number, options: object) => ({ ...Reflect.apply(realFstat, fs, [fd, options]), dev, ino }));
    assert.equal(writeExact(file, WANTED, b.hooks), why);
    fstat.mock.restore();
  }
  assert.equal(fs.readFileSync(file, "utf8"), OLD);
});
