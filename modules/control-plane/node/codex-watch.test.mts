import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import test from "node:test";

import { THREAD } from "./codex-fixture.mts";
import { codexFiles, type CodexDeps, type SignalScope } from "./codex-process.mts";
import { codexReapsIdle } from "./codex-reap.mts";
import { stopCodex } from "./codex-runner.mts";
import type { ProcessRelation } from "./codex-stop.mts";
import { watchCodexTasks } from "./codex-watch.mts";
import { held } from "./process-start.mts";
import { T0, taskId, taskNode } from "./task-fixture.mts";
import { readTask, writeTask, type TaskRecord } from "./task-records.mts";

// Issue #473: the watch reads the start time a spawn could not read while this
// daemon holds the child. When that child ends (lost) or its pid is held by a
// new child (replaced) during the awaited read, the start read is foreign.
const PID = 40_201;

for (const [name, interleave] of [
  ["lost", () => { held.delete(PID); }],
  ["replaced-held", () => { held.set(PID, {} as ChildProcess); }],
] as const) {
  test(`a start read whose held child was ${name} meanwhile is not recorded (issue #473)`, async (t) => {
    const node = taskNode(t, { runtimes: ["claude", "codex"] });
    writeTask(node.paths, { taskId: taskId(1), runtime: "codex", name: "task-1", cwd: node.workspace, permissionMode: "auto",
      state: "started", startedAt: new Date(T0).toISOString(), deadline: new Date(T0 + 3_600_000).toISOString(),
      updatedAt: new Date(T0).toISOString(), sessionId: THREAD, pid: PID });
    held.set(PID, {} as ChildProcess);
    t.after(() => held.delete(PID));
    const codex = { processTree: () => [], processStart: async () => { interleave(); return "foreign"; } };
    await watchCodexTasks({ ...node.deps(), codex });
    assert.equal(readTask(node.paths, taskId(1))?.pidStart, undefined);
  });
}

// Issue #544: a run past its deadline, measured on a synthetic process table
// (start identities, parent relations, the signals sent and every read).
const ROOT = 41_101;
const CHILD = 41_102;
const FOREIGN = 40_777;
type Sent = [number, NodeJS.Signals, SignalScope | undefined];
type Node = ReturnType<typeof taskNode>;

function pastDeadline(node: Node, extra: Partial<TaskRecord> = {}): TaskRecord {
  return writeTask(node.paths, { taskId: taskId(1), runtime: "codex", name: "task-1", cwd: node.workspace, permissionMode: "auto",
    state: "started", startedAt: new Date(T0 - 3_600_000).toISOString(), deadline: new Date(T0 - 60_000).toISOString(),
    updatedAt: new Date(T0 - 3_600_000).toISOString(), sessionId: THREAD, pid: ROOT, pidStart: "root-start", ...extra });
}

// Issue #1066: timesOut makes one start read hit its time limit, the first
// after the first signal ("after signal") or, on a Windows-style table where
// only the group SIGKILL (taskkill /T /F) ends the tree, the first after it.
function table(starts: Map<number, string>, relations: ProcessRelation[], timesOut?: "after signal" | "windows") {
  const signals: Sent[] = [];
  const reads: number[] = [];
  let listed = 0;
  let armed = false;
  let thrown = false;
  const codex: CodexDeps = {
    graceMs: 1,
    processStart: (pid) => {
      reads.push(pid);
      if (armed && !thrown) {
        thrown = true;
        throw Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
      }
      return starts.get(pid) ?? null;
    },
    processRelations: () => { listed += 1; return relations; },
    signal: (pid, signal, scope) => {
      signals.push([pid, signal, scope]);
      const groupKill = signal === "SIGKILL" && scope === "group";
      if (timesOut !== "windows") starts.delete(pid);
      else if (groupKill) starts.clear();
      if (timesOut === "after signal" || (timesOut === "windows" && groupKill)) armed = true;
    },
  };
  return { signals, reads, codex, listed: () => listed };
}

const settled = `kherep-node: task ${taskId(1)}: its root (pid ${ROOT}) is no longer the recorded process; settled from its outcome`;

test("a past-deadline run whose pid now names another process settles in one round; the foreign tree is never listed or signalled (issue #544)", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const proc = table(new Map([[ROOT, "reused-start"], [CHILD, "child-start"], [FOREIGN, "foreign-start"]]), [{ pid: FOREIGN, ppid: ROOT }]);
  pastDeadline(node, { descendants: [{ pid: CHILD, start: "child-start" }] });
  const lines: string[] = [];
  const deps = { ...node.deps(), codex: proc.codex };
  await watchCodexTasks(deps, (line) => lines.push(line));
  await codexReapsIdle();
  const reason = "codex ended without completing the turn";
  const record = readTask(node.paths, taskId(1))!;
  assert.deepEqual([record.state, record.reason, record.descendants], ["failed", reason, undefined]);
  assert.deepEqual(proc.signals, [[CHILD, "SIGTERM", "process"]]);
  assert.equal(proc.listed(), 0);
  assert.equal(proc.reads.includes(FOREIGN), false);
  assert.equal(proc.reads.filter((pid) => pid === ROOT).length, 1);
  assert.deepEqual(node.reports(), [{ taskId: taskId(1), state: "failed", reason, sessionId: THREAD }]);
  assert.deepEqual(lines, [settled, `kherep-node: task ${taskId(1)}: ended 1 process(es) its failed run left running: pid ${CHILD}`]);

  await watchCodexTasks(deps, (line) => lines.push(line));
  await codexReapsIdle();
  assert.deepEqual(node.reports(), []);
  assert.equal(lines.length, 2);
  assert.equal(proc.signals.length, 1);
});

test("a past-deadline run that ended on its own settles from its outcome, not as a max-runtime stop (issue #544)", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const proc = table(new Map(), []);
  pastDeadline(node);
  const files = codexFiles(node.paths, taskId(1));
  fs.mkdirSync(files.dir, { recursive: true });
  fs.writeFileSync(files.events, [{ type: "thread.started", thread_id: THREAD }, { type: "turn.completed" }]
    .map((e) => JSON.stringify(e)).join("\n") + "\n");
  fs.writeFileSync(files.lastMessage, "All tests pass.");
  const lines: string[] = [];
  await watchCodexTasks({ ...node.deps(), codex: proc.codex }, (line) => lines.push(line));
  assert.equal(readTask(node.paths, taskId(1))?.state, "done");
  assert.deepEqual(node.reports(), [{ taskId: taskId(1), state: "done", summary: "All tests pass.", sessionId: THREAD }]);
  assert.deepEqual(proc.signals, []);
  assert.equal(proc.listed(), 0);
  assert.deepEqual(lines, [settled]);
});

test("a live run past its deadline is still stopped with max runtime reached (issue #544)", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const proc = table(new Map([[ROOT, "root-start"], [CHILD, "child-start"]]), [{ pid: CHILD, ppid: ROOT }]);
  pastDeadline(node);
  const lines: string[] = [];
  await watchCodexTasks({ ...node.deps(), codex: proc.codex }, (line) => lines.push(line));
  const record = readTask(node.paths, taskId(1))!;
  assert.deepEqual([record.state, record.reason], ["stopped", "max runtime reached"]);
  assert.deepEqual(proc.signals, [[ROOT, "SIGTERM", "group"], [CHILD, "SIGTERM", "process"]]);
  assert.deepEqual(lines, []);
});

// A held root is the run's process whatever its start reads (for example after
// a time-zone change shifted `ps -o lstart`): its stop fails loudly, as before
// issue #544, and is never recorded as stopped without a signal.
test("a held root whose start read drifted is not recorded stopped past its deadline (issue #544)", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const proc = table(new Map([[ROOT, "root-start-in-new-tz"], [CHILD, "child-start-in-new-tz"]]), [{ pid: CHILD, ppid: ROOT }]);
  pastDeadline(node);
  held.set(ROOT, {} as ChildProcess);
  t.after(() => held.delete(ROOT));
  const lines: string[] = [];
  await watchCodexTasks({ ...node.deps(), codex: proc.codex }, (line) => lines.push(line));
  assert.equal(readTask(node.paths, taskId(1))?.state, "started");
  assert.deepEqual(node.reports(), []);
  assert.deepEqual(proc.signals, []);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /could not stop task .*root process identity changed during capture/);
});

// Issue #1066: a start read of the stop that hit its time limit after the tree
// ended (Windows: taskkill /T /F ended it) left the run started, logged as a
// failed stop; the next round settled it failed, never as a max-runtime stop.
test("T4 a deadline stop whose read timed out after the tree ended is recorded stopped with max runtime reached (issue #1066)", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const proc = table(new Map([[ROOT, "root-start"], [CHILD, "child-start"]]), [{ pid: CHILD, ppid: ROOT }], "windows");
  pastDeadline(node);
  const lines: string[] = [];
  await watchCodexTasks({ ...node.deps(), codex: proc.codex }, (line) => lines.push(line));
  const record = readTask(node.paths, taskId(1))!;
  assert.deepEqual([record.state, record.reason], ["stopped", "max runtime reached"]);
  assert.deepEqual(node.reports(), [{ taskId: taskId(1), state: "stopped", reason: "max runtime reached", sessionId: THREAD }]);
  assert.deepEqual(proc.signals, [[ROOT, "SIGTERM", "group"], [CHILD, "SIGTERM", "process"], [ROOT, "SIGKILL", "group"]]);
  assert.deepEqual(lines, []);
});

test("T5 a deadline stop whose read timed out while a captured child still runs stays a failed stop (issue #1066)", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const proc = table(new Map([[ROOT, "root-start"], [CHILD, "child-start"]]), [{ pid: CHILD, ppid: ROOT }], "after signal");
  pastDeadline(node);
  const lines: string[] = [];
  await watchCodexTasks({ ...node.deps(), codex: proc.codex }, (line) => lines.push(line));
  assert.equal(readTask(node.paths, taskId(1))?.state, "started");
  assert.deepEqual(node.reports(), []);
  assert.deepEqual(proc.signals, [[ROOT, "SIGTERM", "group"]]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /could not stop task .*ETIMEDOUT; the root is no longer the recorded process, so nothing was forced$/);
});

const deadlineReason = "max runtime reached";
const operatorReason = "stopped by the operator";

function writeCompletedExit(node: Node): void {
  const files = codexFiles(node.paths, taskId(1));
  fs.mkdirSync(files.dir, { recursive: true });
  fs.writeFileSync(files.events, '{"type":"turn.completed"}\n');
  fs.writeFileSync(files.exit, '{"code":0,"signal":null}');
}

for (const [stop, evidence] of [
  ["deadline", "gone"], ["deadline", "reused"], ["deadline", "exit"],
  ["operator", "reused"], ["operator", "exit"], ["owner", "exit"],
] as const) {
  test(`an unconfirmed ${stop} stop settles failed on later ${evidence} evidence (issue #1092)`, async (t) => {
    const node = taskNode(t, { runtimes: ["codex"] });
    const starts = new Map([[ROOT, "root-start"], [CHILD, "child-start"]]);
    const proc = table(starts, [{ pid: CHILD, ppid: ROOT }], "after signal");
    const record = pastDeadline(node, stop === "deadline" ? {} : { deadline: new Date(T0 + 60_000).toISOString() });
    const deps = { ...node.deps(), codex: proc.codex };
    const reason = stop === "deadline" ? deadlineReason : stop === "operator" ? operatorReason : "stopped by task owner";
    if (stop === "owner") {
      writeTask(node.paths, { ...record, taskControlRecoveryRunVersion: "measured-run" });
    }
    if (stop === "deadline") await watchCodexTasks(deps);
    else await assert.rejects(stopCodex({ taskId: record.taskId }, deps, reason, true), /ETIMEDOUT/);
    assert.equal(readTask(node.paths, record.taskId)?.state, "started");
    assert.deepEqual(node.reports(), []);
    assert.deepEqual(proc.signals, [[ROOT, "SIGTERM", "group"]]);

    if (evidence === "exit") writeCompletedExit(node);
    if (evidence === "reused") starts.set(ROOT, "replacement-start");
    await watchCodexTasks(deps);
    await watchCodexTasks(deps);
    await codexReapsIdle();
    const failure = `${reason}; process tree stop not confirmed`;
    const settledRecord = readTask(node.paths, record.taskId)!;
    assert.deepEqual([settledRecord.state, settledRecord.reason], ["failed", failure]);
    assert.deepEqual(node.reports(), [{ taskId: record.taskId, state: "failed", reason: failure, sessionId: THREAD }]);
    assert.deepEqual(proc.signals, [[ROOT, "SIGTERM", "group"]]);
  });
}

test("an unconfirmed operator stop stays active through an unreadable root and can later be confirmed (issue #1092)", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const starts = new Map([[ROOT, "root-start"], [CHILD, "child-start"]]);
  const proc = table(starts, [{ pid: CHILD, ppid: ROOT }]);
  const record = pastDeadline(node);
  let captureFails = true;
  let unreadable = false;
  const deps = { ...node.deps(), codex: { ...proc.codex,
    processStart: (pid: number) => {
      if (unreadable) throw new Error("identity read failed");
      return proc.codex.processStart!(pid);
    },
    processRelations: () => {
      if (captureFails) throw new Error("capture failed");
      return proc.codex.processRelations!();
    },
  } };
  await assert.rejects(stopCodex({ taskId: record.taskId }, deps, operatorReason), /capture failed/);
  unreadable = true;
  await watchCodexTasks(deps);
  assert.equal(readTask(node.paths, record.taskId)?.state, "started");
  assert.deepEqual(proc.signals, []);
  assert.deepEqual(node.reports(), []);

  unreadable = false;
  captureFails = false;
  await watchCodexTasks(deps);
  await watchCodexTasks(deps);
  assert.equal(readTask(node.paths, record.taskId)?.state, "stopped");
  assert.deepEqual(proc.signals, [[ROOT, "SIGTERM", "group"], [CHILD, "SIGTERM", "process"]]);
  assert.deepEqual(node.reports(), [{ taskId: record.taskId, state: "stopped", reason: operatorReason, sessionId: THREAD }]);
});

test("the watch lets an in-flight stop finish confirming its tree (issue #1092)", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const record = pastDeadline(node);
  let running = true;
  let watch: Promise<void> | undefined;
  const deps = { ...node.deps(), codex: {
    processStart: async () => { await watch; return running ? "root-start" : null; },
    processRelations: () => [],
    signal: () => {
      running = false;
      writeCompletedExit(node);
      watch = watchCodexTasks(deps);
    },
  } };
  await stopCodex({ taskId: record.taskId }, deps, operatorReason);
  await watch;
  assert.deepEqual(node.reports(), [{ taskId: record.taskId, state: "stopped", reason: operatorReason, sessionId: THREAD }]);
});

test("a retry that loses the live root before capture leaves the prior stop unconfirmed (issue #1092)", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const record = pastDeadline(node);
  const signals: Sent[] = [];
  let captureFails = true;
  let rootSeen = false;
  const deps = { ...node.deps(), codex: {
    processStart: () => {
      if (captureFails) return "root-start";
      if (rootSeen) return "replacement-start";
      rootSeen = true;
      return "root-start";
    },
    processRelations: () => {
      if (captureFails) throw new Error("capture failed");
      assert.fail("must not list the replacement's tree");
    },
    signal: (...sent: Sent) => { signals.push(sent); },
  } };
  await watchCodexTasks(deps);
  captureFails = false;
  await watchCodexTasks(deps);
  await watchCodexTasks(deps);
  const reason = `${deadlineReason}; process tree stop not confirmed`;
  assert.deepEqual(node.reports(), [{ taskId: record.taskId, state: "failed", reason, sessionId: THREAD }]);
  assert.deepEqual(signals, []);
});

for (const changed of ["terminal", "replacement"] as const) {
  test(`an awaited stop-recovery identity read preserves a ${changed} record (issue #1092)`, async (t) => {
    const node = taskNode(t, { runtimes: ["codex"] });
    const record = pastDeadline(node);
    const deps = { ...node.deps(), codex: {
      processStart: () => "root-start",
      processRelations: () => { throw new Error("capture failed"); },
    } };
    await watchCodexTasks(deps);
    let update: TaskRecord | undefined;
    await watchCodexTasks({ ...deps, codex: { ...deps.codex, processStart: async () => {
      await Promise.resolve();
      const fresh = readTask(node.paths, record.taskId)!;
      update = writeTask(node.paths, changed === "terminal" ? { ...fresh, state: "done" }
        : { ...fresh, pid: ROOT + 1, pidStart: "new-run", deadline: new Date(T0 + 60_000).toISOString() });
      return null;
    } } });
    assert.ok(update);
    assert.deepEqual(readTask(node.paths, record.taskId), update);
    assert.deepEqual(node.reports(), []);
  });
}

test("an awaited read for one task leaves another task's newer terminal record alone (issue #1092)", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const first = pastDeadline(node, { taskId: taskId(0) });
  const second = pastDeadline(node, { codexStopIntent: deadlineReason });
  writeCompletedExit(node);
  await watchCodexTasks({ ...node.deps(), codex: {
    processStart: async () => {
      await Promise.resolve();
      writeTask(node.paths, { ...second, state: "stopped", reason: deadlineReason }, T0);
      return "replacement-start";
    },
  } });
  assert.equal(readTask(node.paths, first.taskId)?.state, "failed");
  assert.equal(readTask(node.paths, second.taskId)?.state, "stopped");
  assert.deepEqual(node.reports().map(({ taskId: reported }) => reported), [first.taskId]);
});
