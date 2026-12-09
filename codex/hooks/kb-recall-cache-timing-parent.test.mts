import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { rankingCache } from "./kb-recall-cache.mts";
import { installWindowsCacheDiagnostic } from "./kb-recall-cache-frame.fixture.mts";

const label = "Windows ACL write parent-first: ";
const ready = "kherep-acl-phase:ready-to-reply\n";
const stockTimer = globalThis.setTimeout;
const stockClear = globalThis.clearTimeout;

// The stock cache writer owns the guard. No shell or cache slot is created.
class OwnedChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed: string[] = [];
  private closed = false;
  finish(code: number | null, signal: NodeJS.Signals | null) {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, signal);
  }
  unref() { return this; }
  kill(signal: NodeJS.Signals) {
    this.killed.push(signal);
    queueMicrotask(() => this.finish(null, signal));
    return true;
  }
}
const hint = { binding: "a".repeat(64), ids: ["37"], truncated: false, createdAt: 42 };
const cases: ReadonlyArray<{ reason: string; fire: (child: OwnedChild) => void; smallerBudget?: boolean }> = [
  { reason: "deadline", fire: child => { child.stderr.write(ready); }, smallerBudget: true },
  { reason: "process-error", fire: child => { child.emit("error", new Error("fixture spawn event")); } },
  { reason: "stdin-error", fire: child => { child.stdin.emit("error", new Error("fixture input event")); } },
  { reason: "stderr", fire: child => { child.stderr.write(ready + "fixture ordinary stderr\n"); } },
  { reason: "stdout-overlength", fire: child => { child.stdout.write("fixture output"); } },
  { reason: "invalid-close", fire: child => { child.finish(1, null); } },
  { reason: "accepted-close", fire: child => {
    child.stderr.write(ready);
    child.stdout.write("ok");
    child.finish(0, null);
  } },
];

test("the Windows traced calibration reports the first stock parent decision", { skip: process.platform !== "win32", timeout: 8_000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-recall-parent-"));
  t.after(() => fs.rmdirSync(home));
  const reports: { reason: string; reports: string[] }[] = [];
  assert.equal(Object.hasOwn(process.env, "NODE_PENDING_PIPE_INSTANCES"), false);
  for (const context of [true, false]) {
    for (const scenario of context ? cases : [cases[3]]) {
      await t.test((context ? "calibration " : "ordinary ") + scenario.reason, async sub => {
        const child = new OwnedChild();
        const lines: string[] = [];
        let launches = 0;
        const spawn = sub.mock.method(childProcess, "spawn", () => {
          launches++;
          queueMicrotask(() => {
            assert.equal(globalThis.setTimeout, stockTimer);
            scenario.fire(child);
          });
          return child as unknown as ChildProcess;
        });
        syncBuiltinESMExports();
        const restore = installWindowsCacheDiagnostic(sub.mock, line => lines.push(line), context);
        try {
          await rankingCache(home, ["isolated"], () => scenario.smallerBudget ? 280 : 1_750).write(hint, hint.createdAt);
          assert.equal(launches, 1);
          assert.deepEqual(child.killed, scenario.reason === "accepted-close" ? [] : ["SIGKILL"]);
          assert.equal(fs.existsSync(path.join(home, ".cache")), false);
        } finally {
          await restore();
          spawn.mock.restore();
          syncBuiltinESMExports();
        }
        assert.equal(globalThis.setTimeout, stockTimer);
        assert.equal(globalThis.clearTimeout, stockClear);
        reports.push({ reason: scenario.reason, reports: lines.filter(line => line.startsWith(label)) });
      });
    }
  }
  assert.deepEqual(reports,
    [...cases.map(scenario => ({ reason: scenario.reason, reports: [label + scenario.reason] })),
      { reason: "stderr", reports: [] }]);
});
