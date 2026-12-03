import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { defaultTreeKill, killRootAfter, startTreeKill, type TreeKillRun } from "./kb-recall.mts";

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
  for (const run of [startTreeKill(undefined, node("setTimeout(() => {}, 3000)")), startTreeKill(42, undefined)]) {
    assert.equal(await run.end, "none");
    await run.killerDone;
  }
});

test("a tree kill settles when the killer exits, before its grace period", async () => {
  const started = Date.now();
  const run = startTreeKill(42, node("", 30_000));
  assert.equal(await run.end, "exit");
  await run.killerDone;
  assert.ok(Date.now() - started < 20_000, "settled by the killer's exit, not by the grace period");
});

test("a tree kill settles when the killer cannot start", async () => {
  const started = Date.now();
  for (const killer of [{ file: path.resolve("synthetic-missing-killer"), args: () => [], graceMs: 30_000 },
    { file: "invalid\0killer", args: () => [], graceMs: 30_000 }]) {
    const run = startTreeKill(42, killer);
    assert.equal(await run.end, "error");
    await run.killerDone;
  }
  assert.ok(Date.now() - started < 20_000, "settled by the spawn error, not by the grace period");
});

test("a tree kill settles after its grace period when the killer hangs, and its killer ends later", async () => {
  const started = Date.now();
  const run = startTreeKill(42, node("setTimeout(() => {}, 1500)", 50));
  assert.equal(await run.end, "grace");
  assert.ok(Date.now() - started < 1_400, "settled by the grace period, not by the killer's exit");
  // The killer is unref'd so it never holds the hook open; the test holds the loop while it waits.
  const keepAlive = setInterval(() => {}, 1_000);
  try { await run.killerDone; } finally { clearInterval(keepAlive); }
  assert.ok(Date.now() - started >= 1_400, "killerDone waited for the killer's exit");
});

// Issue #1109: a root killed while taskkill /T still runs hides its descendants from it.
test("the root is killed at once after a finished tree kill, and only after the killer ended past its grace period", async () => {
  let killerEnded = (): void => {};
  const run: TreeKillRun = { end: Promise.resolve("grace"), killerDone: new Promise<void>((resolve) => { killerEnded = resolve; }) };
  for (const end of ["none", "exit", "error"] as const) {
    let killed = 0;
    killRootAfter(run, end, () => { killed++; });
    assert.equal(killed, 1, `${end}: killed at once`);
  }
  let killed = 0;
  killRootAfter(run, "grace", () => { killed++; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(killed, 0, "grace: not killed while the killer still runs");
  killerEnded();
  await run.killerDone;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(killed, 1, "grace: killed once the killer ended");
});
