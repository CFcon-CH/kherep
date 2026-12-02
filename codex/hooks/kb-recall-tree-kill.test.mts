import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { defaultTreeKill, startTreeKill } from "./kb-recall.mts";

// The tree kill only runs on Windows in production; these tests drive its pieces on every platform.
const node = (script: string, graceMs?: number) => ({ file: process.execPath, args: () => ["-e", script], graceMs });

test("the default tree kill needs an absolute SystemRoot and calls taskkill on the whole tree", () => {
  assert.equal(defaultTreeKill({}), undefined);
  assert.equal(defaultTreeKill({ SystemRoot: "Windows" }), undefined);
  const root = path.resolve("synthetic-windows");
  const killer = defaultTreeKill({ SystemRoot: root });
  assert.equal(killer?.file, path.join(root, "System32", "taskkill.exe"));
  assert.deepEqual(killer?.args(42), ["/PID", "42", "/T", "/F"]);
});

test("a tree kill without a process or a killer settles at once", async () => {
  await startTreeKill(undefined, node("setTimeout(() => {}, 3000)"));
  await startTreeKill(42, undefined);
});

test("a tree kill settles when the killer exits, before its grace period", async () => {
  const started = Date.now();
  await startTreeKill(42, node("", 30_000));
  assert.ok(Date.now() - started < 20_000, "settled by the killer's exit, not by the grace period");
});

test("a tree kill settles when the killer cannot start", async () => {
  const started = Date.now();
  await startTreeKill(42, { file: path.resolve("synthetic-missing-killer"), args: () => [], graceMs: 30_000 });
  assert.ok(Date.now() - started < 20_000, "settled by the spawn error, not by the grace period");
  await startTreeKill(42, { file: "invalid\0killer", args: () => [], graceMs: 30_000 });
});

test("a tree kill settles after its grace period when the killer hangs", async () => {
  const started = Date.now();
  await startTreeKill(42, node("setTimeout(() => {}, 3000)", 50));
  assert.ok(Date.now() - started < 2_500, "settled by the grace period, not by the killer's exit");
});
