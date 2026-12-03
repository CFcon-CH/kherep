import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { RESTART_DELAY_MS, openSupervisorLog, startWindowsServiceSupervisor, validateSupervisorRuntime } from "./service-supervisor.mts";
import type { ServiceBinding } from "./service-types.mts";

const source = { root: path.join(os.tmpdir(), "kherep-pin-source"), commit: "a".repeat(40), digest: "b".repeat(64),
  kind: "pin" as const, verified: true };
function fixture(t: test.TestContext): ServiceBinding {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-supervisor-lifecycle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { serviceName: "Kherep Node", taskPath: "\\Kherep\\", platform: "win32", workspace: root,
    configRoot: path.join(root, "config"), nodeExecutable: path.join(root, "node", "node.exe"),
    logFile: path.join(root, "daemon.log"), supervisorGeneration: "22222222-2222-4222-8222-222222222222", source };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
class Child extends EventEmitter { kills = 0; kill() { this.kills++; return true; } }

test("supervisor runtime rejects a source root that differs from the binding", (t) => {
  const binding = fixture(t);
  const runtime = { nodeExecutable: binding.nodeExecutable, sourceRoot: path.join(binding.workspace, "other"), env: {},
    captureSource: () => binding.source };
  assert.throws(() => validateSupervisorRuntime(binding, runtime), /source root/);
  assert.doesNotThrow(() => validateSupervisorRuntime(binding, { ...runtime, sourceRoot: binding.source.root,
    realpath: value => value.toUpperCase() }));
});

test("the default dependencies open the bound log and fail closed on the live runtime check", async (t) => {
  const binding = fixture(t);
  const supervisor = startWindowsServiceSupervisor(binding, { spawnChild: () => assert.fail("no child without a verified runtime") });
  await assert.rejects(supervisor.done);
  assert.equal(fs.existsSync(binding.logFile!), true, "the default log opener creates the log");
  await assert.rejects(supervisor.stop(), "stop after a failure returns the settled promise");
});

test("a failing source check rejects done once and closes the log once", async (t) => {
  const binding = fixture(t);
  const closed: number[] = [];
  const supervisor = startWindowsServiceSupervisor(binding, {
    openLog: () => 5, closeLog: fd => { closed.push(fd); }, drainActive: () => false,
    verifySource: () => { throw new Error("synthetic source drift"); },
    spawnChild: () => assert.fail("no child after a failed source check"),
  });
  await assert.rejects(supervisor.done, /synthetic source drift/);
  await assert.rejects(supervisor.stop(), /synthetic source drift/);
  assert.deepEqual(closed, [5]);
});

test("a throwing spawn reports the start failure and retries after the restart delay", async (t) => {
  const binding = fixture(t);
  const errors = t.mock.method(console, "error", () => {});
  const sleeps: Array<{ milliseconds: number; resume(): void }> = [];
  const children: Child[] = [];
  let spawns = 0;
  const supervisor = startWindowsServiceSupervisor(binding, {
    openLog: () => 6, closeLog: () => {}, drainActive: () => false, verifySource: () => {},
    sleep: milliseconds => new Promise<void>(resume => { sleeps.push({ milliseconds, resume }); }),
    spawnChild: () => {
      if (spawns++ === 0) throw new Error("synthetic spawn failure");
      const child = new Child(); children.push(child); return child;
    },
  });
  await tick();
  assert.equal(errors.mock.callCount(), 1);
  assert.match(String(errors.mock.calls[0].arguments[0]), /daemon start failed/);
  assert.equal(sleeps.length, 1);
  assert.equal(sleeps[0].milliseconds, RESTART_DELAY_MS);
  sleeps.shift()!.resume(); await tick();
  assert.equal(children.length, 1);
  await supervisor.stop();
  assert.equal(children[0].kills, 1, "stop kills the running child");
  assert.equal(children[0].listenerCount("close"), 0, "stop detaches the child listeners");
  await supervisor.stop();
  assert.equal(children[0].kills, 1, "a second stop is a no-op");
});

test("a restart that ends after stop starts no further child", async (t) => {
  const binding = fixture(t);
  const sleeps: Array<() => void> = [];
  const children: Child[] = [];
  const supervisor = startWindowsServiceSupervisor(binding, {
    openLog: () => 7, closeLog: () => {}, drainActive: () => false, verifySource: () => {},
    sleep: () => new Promise<void>(resume => { sleeps.push(resume); }),
    spawnChild: () => { const child = new Child(); children.push(child); return child; },
  });
  await tick();
  children[0].emit("close", 1);
  await tick();
  assert.equal(sleeps.length, 1);
  await supervisor.stop();
  sleeps.shift()!(); await tick();
  assert.equal(children.length, 1);
});

test("the supervisor log refuses a symbolic link", (t) => {
  const binding = fixture(t);
  const target = path.join(binding.workspace, "target.log");
  fs.writeFileSync(target, "");
  try { fs.symlinkSync(target, binding.logFile!); } catch { t.skip("symbolic links unavailable"); return; }
  assert.throws(() => openSupervisorLog(binding.logFile!), /regular file/);
});

test("the supervisor entry point rejects an invalid payload with exit code 1", () => {
  const entry = fileURLToPath(new URL("./service-supervisor.mts", import.meta.url));
  const result = spawnSync(process.execPath, [entry, "not a payload"], { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /kherep-node service supervisor: Windows service supervisor payload size is invalid/);
});
