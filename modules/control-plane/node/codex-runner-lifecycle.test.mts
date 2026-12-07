import assert from "node:assert/strict";
import test from "node:test";

import { THREAD } from "./codex-fixture.mts";
import type { CodexDeps } from "./codex-process.mts";
import { continueTask, stopTask, type RunnerDeps } from "./session-runner.mts";
import { TASK, T0, taskId, taskNode } from "./task-fixture.mts";
import { readTask, writeTask, type TaskRecord } from "./task-records.mts";

const stop = { taskId: TASK };
const resume = { taskId: TASK, prompt: "Continue the synthetic task." };
const recorded = new Date(T0).toISOString();

function codexRecord(cwd: string, fields: Partial<TaskRecord> = {}): TaskRecord {
  return { taskId: TASK, runtime: "codex", name: "task-3f2a1b0c", permissionMode: "auto", cwd,
    state: "stopped", sessionId: THREAD, startedAt: recorded, updatedAt: recorded,
    deadline: new Date(T0 + 60_000).toISOString(), ...fields };
}

function resumeDeps(deps: RunnerDeps): RunnerDeps {
  return { ...deps, codex: {
    findCodex: () => { throw new Error("unexpected launch lookup for a refused continue"); },
    processStart: () => { throw new Error("unexpected process probe for an already stopped task"); },
  } };
}

test("continue refuses persisted Codex tasks when policy or the saved thread no longer permits it", async t => {
  const cases = [
    { name: "sessions disabled", sessions: { enabled: false, runtimes: ["codex"] }, sessionId: THREAD,
      message: "sessions are not enabled on this node" },
    { name: "runtime removed", sessions: { runtimes: ["claude"] }, sessionId: THREAD,
      message: "runtime codex is not supported on this node yet" },
    { name: "thread was not recorded", sessions: { runtimes: ["claude", "codex"] }, sessionId: undefined,
      message: "the task's session id is not known yet" },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async child => {
      const node = taskNode(child, scenario.sessions);
      writeTask(node.paths, codexRecord(node.workspace, { sessionId: scenario.sessionId }), T0);
      const saved = readTask(node.paths, TASK);
      assert.ok(saved);
      assert.equal(saved.sessionId, scenario.sessionId);
      await assert.rejects(continueTask(resume, resumeDeps(node.deps())), { message: scenario.message });
      assert.deepEqual(readTask(node.paths, TASK), saved);
      assert.deepEqual([node.calls, node.reports()], [[], []]);
    });
  }
});

test("continuing a stopped Codex task respects the shared active slot limit", async t => {
  const node = taskNode(t, { runtimes: ["claude", "codex"], maxConcurrent: 1 });
  const saved = writeTask(node.paths, codexRecord(node.workspace), T0);
  const sibling = writeTask(node.paths, codexRecord(node.workspace, {
    taskId: taskId(2), runtime: "claude", name: "task-00000002", state: "started",
    sessionId: "0199a000-0000-7000-8000-000000000002", shortId: "abcd1234",
  }), T0);

  await assert.rejects(continueTask(resume, resumeDeps(node.deps())), {
    message: "this node runs at most 1 task sessions at a time",
  });
  assert.deepEqual(readTask(node.paths, TASK), saved);
  assert.deepEqual(readTask(node.paths, sibling.taskId), sibling);
  assert.deepEqual([node.calls, node.reports()], [[], []]);
});

function deferredCapture(pid: number, start: string) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const signals: [number, NodeJS.Signals][] = [];
  let captured = false, running = true;
  const codex: CodexDeps = {
    async processTree(root) {
      assert.equal(root, pid);
      assert.equal(captured, false, "a second stop must not capture the process tree");
      captured = true;
      entered.resolve();
      await release.promise;
      return [{ pid, start }];
    },
    processStart(root) {
      assert.equal(root, pid);
      return running ? start : null;
    },
    signal(root, signal) {
      assert.equal(root, pid);
      signals.push([root, signal]);
      running = false;
    },
  };
  return { codex, signals, release: release.resolve, async reached(stopping: Promise<unknown>) {
    await Promise.race([entered.promise, stopping.then(() => assert.fail("stop returned before reaching capture"))]);
  } };
}

test("a second operator stop cannot overtake an in-flight capture", async t => {
  const node = taskNode(t);
  const pid = 4_000_000, pidStart = "synthetic-start";
  const saved = writeTask(node.paths, codexRecord(node.workspace, { state: "started", pid, pidStart }), T0);
  const capture = deferredCapture(pid, pidStart);
  const deps = { ...node.deps(), codex: capture.codex };
  const stopping = stopTask(stop, deps);
  try {
    await capture.reached(stopping);
    await assert.rejects(stopTask(stop, deps), { message: "a process tree stop is already in progress" });
    assert.deepEqual(readTask(node.paths, TASK), { ...saved, operatorStoppedAt: recorded });
    assert.deepEqual([capture.signals, node.reports()], [[], []]);
  } finally {
    capture.release();
    await stopping.catch(() => {});
  }

  assert.deepEqual(await stopping, { taskId: TASK, state: "stopped" });
  assert.deepEqual(capture.signals, [[pid, "SIGTERM"]]);
  assert.equal(readTask(node.paths, TASK)?.state, "stopped");
  assert.deepEqual(node.reports(), [{ taskId: TASK, state: "stopped", reason: "stopped by the operator", sessionId: THREAD }]);
});

test("a replacement observed before the stop remembers its capture stays untouched", async t => {
  const node = taskNode(t);
  const pid = 4_000_000, pidStart = "synthetic-start";
  const saved = writeTask(node.paths, codexRecord(node.workspace, { state: "started", pid, pidStart }), T0);
  const capture = deferredCapture(pid, pidStart);
  const stopping = stopTask(stop, { ...node.deps(), codex: capture.codex });
  try {
    await capture.reached(stopping);
    const replacement = writeTask(node.paths, { ...saved, pid: 5_000_000, pidStart: "replacement-start",
      sessionId: "0199a000-0000-7000-8000-000000000002" }, T0 + 1);
    const refused = assert.rejects(stopping, { message: "task run changed while stop was in progress" });
    capture.release();
    await refused;
    assert.deepEqual(readTask(node.paths, TASK), replacement);
    assert.deepEqual([capture.signals, node.reports()], [[], []]);
  } finally {
    capture.release();
    await stopping.catch(() => {});
  }
});
