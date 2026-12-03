import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import type { TaskControlExecuteBody, TaskControlQueryResultBody, TaskControlResultBody } from "../protocol-task-control.mts";
import {
  applyQueryResult, beginOperation, completeOperation, latestStatus, pendingControlQueries, pendingControlSubmits,
  pendingResults, queueControlRequest, readControlRequest, receiptResult, recoverOperation, recoverOperations,
} from "./task-control-store.mts";
import { runVersionOf } from "./task-control-run.mts";
import { taskNode, TASK, T0, taskId } from "./task-fixture.mts";
import { readTask, writeTask } from "./task-records.mts";

const OWNER = "00000000-0000-4000-8000-0000000000bb";
const TARGET = "00000000-0000-4000-8000-0000000000aa";
const OPERATION = "20000000-0000-4000-8000-000000000002";
const BROKEN = "20000000-0000-4000-8000-0000000000ff";
const requestId = (n: number): string => `10000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const execute: TaskControlExecuteBody = {
  name: "task.control.execute", operationId: OPERATION, requestId: requestId(1), taskId: TASK, action: "status",
  ownerNodeId: OWNER, targetNodeId: TARGET, runtime: "codex",
  origin: { kind: "source-request", sourceRequestId: "30000000-0000-4000-8000-000000000001" }, grantVersion: 1,
};
const result: TaskControlResultBody = {
  name: "task.control.result", operationId: OPERATION, taskId: TASK, state: "succeeded", runtime: "codex",
  taskState: "running", processState: "running", runVersion: "a".repeat(64), observedAt: new Date(T0).toISOString(),
  freshness: "fresh", stopSupported: true, stopConfirmed: false,
};
const submit = (n: number, extra: Record<string, unknown> = {}) =>
  ({ name: "task.control.submit" as const, requestId: requestId(n), action: "status" as const, taskId: TASK, ...extra });
const answer = (n: number, extra: Partial<TaskControlQueryResultBody> = {}): TaskControlQueryResultBody => ({
  name: "task.control.query.result", requestId: requestId(n), operationId: OPERATION, state: "succeeded", taskId: TASK,
  targetNodeId: TARGET, action: "status", freshness: "cached", ...extra,
});

function corrupt(dir: string, id: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), "{not json");
}

test("a reused operation id with other arguments replays only a stored result", (t) => {
  const node = taskNode(t);
  assert.equal(beginOperation(node.paths, execute, T0).kind, "execute");
  const other = { ...execute, action: "stop" as const };
  assert.equal(beginOperation(node.paths, execute, T0 + 1).kind, "inflight", "same arguments while executing");
  assert.equal(beginOperation(node.paths, other, T0 + 1).kind, "inflight", "other arguments without a result");
  completeOperation(node.paths, OPERATION, result, T0 + 2);
  assert.deepEqual(beginOperation(node.paths, other, T0 + 3), { kind: "replay", result });
});

test("completion and receipt ignore absent, settled and receipted operations", (t) => {
  const node = taskNode(t);
  completeOperation(node.paths, OPERATION, result, T0);
  receiptResult(node.paths, OPERATION, T0);
  assert.equal(fs.existsSync(path.join(node.paths.taskControl, "operations", `${OPERATION}.json`)), false);
  beginOperation(node.paths, execute, T0);
  receiptResult(node.paths, OPERATION, T0 + 1);
  assert.deepEqual(pendingResults(node.paths), [], "an executing operation has no result to receipt");
  completeOperation(node.paths, OPERATION, result, T0 + 2);
  completeOperation(node.paths, OPERATION, { ...result, state: "failed" }, T0 + 3);
  assert.deepEqual(pendingResults(node.paths), [result], "the first completion stays");
  receiptResult(node.paths, OPERATION, T0 + 4);
  const file = path.join(node.paths.taskControl, "operations", `${OPERATION}.json`);
  const receipted = fs.readFileSync(file, "utf8");
  receiptResult(node.paths, OPERATION, T0 + 5);
  assert.equal(fs.readFileSync(file, "utf8"), receipted, "a second receipt leaves the record unchanged");
});

test("unreadable operation journals are skipped by listing and recovery", (t) => {
  const node = taskNode(t);
  const operations = path.join(node.paths.taskControl, "operations");
  corrupt(operations, BROKEN);
  beginOperation(node.paths, execute, T0);
  assert.deepEqual(pendingResults(node.paths), []);
  recoverOperations(node.paths, T0 + 1);
  assert.equal(fs.readFileSync(path.join(operations, `${BROKEN}.json`), "utf8"), "{not json");
  assert.equal(pendingResults(node.paths)[0]?.errorCode, "recovery_required");
  recoverOperation(node.paths, OPERATION, T0 + 2);
  recoverOperation(node.paths, requestId(99), T0 + 2);
  assert.equal(pendingResults(node.paths).length, 1, "settled and absent operations are not recovered again");
});

test("stop recovery without a matching local run leaves the task untouched", (t) => {
  const node = taskNode(t);
  const stopWithout = { ...execute, operationId: requestId(50), action: "stop" as const };
  beginOperation(node.paths, stopWithout, T0);
  const missing = { ...execute, operationId: requestId(51), taskId: taskId(7), action: "stop" as const, expectedRunVersion: "b".repeat(64) };
  beginOperation(node.paths, missing, T0);
  recoverOperations(node.paths, T0 + 1);
  assert.equal(readTask(node.paths, taskId(7)), null);
  assert.equal(pendingResults(node.paths).length, 2);
  assert.ok(pendingResults(node.paths).every(entry => entry.errorCode === "recovery_required"));
});

test("stop recovery keeps an earlier operator stop time", (t) => {
  const node = taskNode(t);
  const stoppedAt = new Date(T0 - 1_000).toISOString();
  const task = writeTask(node.paths, {
    taskId: TASK, runtime: "codex", name: "task-run", cwd: node.workspace, permissionMode: "auto", state: "running",
    startedAt: new Date(T0).toISOString(), deadline: new Date(T0 + 60_000).toISOString(),
    updatedAt: new Date(T0).toISOString(), pid: 1234, pidStart: "start", operatorStoppedAt: stoppedAt,
  });
  const stop = { ...execute, action: "stop" as const, expectedRunVersion: runVersionOf(task)! };
  beginOperation(node.paths, stop, T0);
  recoverOperations(node.paths, T0 + 1);
  assert.equal(readTask(node.paths, TASK)?.operatorStoppedAt, stoppedAt);
});

test("a control request id is reused only with identical arguments", (t) => {
  const node = taskNode(t);
  queueControlRequest(node.paths, submit(1), T0);
  queueControlRequest(node.paths, submit(1), T0 + 1);
  assert.equal(readControlRequest(node.paths, requestId(1))?.createdAt, new Date(T0).toISOString());
  assert.throws(() => queueControlRequest(node.paths, submit(1, { action: "stop" }), T0 + 2), /different arguments/);
});

test("query results that do not match the request or its prior answer are ignored", (t) => {
  const node = taskNode(t);
  applyQueryResult(node.paths, answer(9), T0);
  assert.equal(readControlRequest(node.paths, requestId(9)), null, "an unknown request stays absent");
  queueControlRequest(node.paths, submit(1), T0);
  applyQueryResult(node.paths, answer(1, { action: "stop" }), T0 + 1);
  applyQueryResult(node.paths, answer(1, { taskId: taskId(8) }), T0 + 1);
  assert.equal(readControlRequest(node.paths, requestId(1))?.result, undefined);
  const pending = answer(1, { state: "pending", freshness: "unavailable" });
  applyQueryResult(node.paths, pending, T0 + 2);
  applyQueryResult(node.paths, answer(1, { operationId: requestId(77) }), T0 + 3);
  assert.deepEqual(readControlRequest(node.paths, requestId(1))?.result, pending, "a different operation id");
  queueControlRequest(node.paths, submit(2, { taskId: undefined }), T0);
  applyQueryResult(node.paths, answer(2, { state: "pending", freshness: "unavailable" }), T0 + 4);
  applyQueryResult(node.paths, answer(2, { taskId: taskId(9) }), T0 + 5);
  assert.equal(readControlRequest(node.paths, requestId(2))?.result?.state, "pending", "a different task id");
  applyQueryResult(node.paths, answer(2), T0 + 6);
  const settled = answer(2, { operationId: undefined, taskId: undefined, state: "denied", freshness: "unavailable", errorCode: "task_unknown" });
  applyQueryResult(node.paths, settled, T0 + 7);
  assert.equal(readControlRequest(node.paths, requestId(2))?.result?.state, "succeeded", "a settled answer needs an operation id");
});

test("request listings and the latest status skip unreadable records", (t) => {
  const node = taskNode(t);
  corrupt(path.join(node.paths.taskControl, "requests"), BROKEN);
  queueControlRequest(node.paths, submit(1), T0);
  queueControlRequest(node.paths, submit(2), T0);
  queueControlRequest(node.paths, submit(3, { action: "stop" }), T0);
  queueControlRequest(node.paths, submit(4), T0);
  assert.equal(latestStatus(node.paths, TASK), null);
  applyQueryResult(node.paths, answer(1, { observedAt: "older" }), T0 + 1);
  applyQueryResult(node.paths, answer(2, { observedAt: "newer" }), T0 + 5);
  applyQueryResult(node.paths, answer(3, { action: "stop" }), T0 + 9);
  applyQueryResult(node.paths, answer(4, { state: "pending", freshness: "unavailable" }), T0 + 9);
  assert.deepEqual(pendingControlSubmits(node.paths), []);
  assert.deepEqual(pendingControlQueries(node.paths), [{ name: "task.control.query", requestId: requestId(4) }]);
  assert.equal(latestStatus(node.paths, TASK)?.observedAt, "newer");
  assert.equal(latestStatus(node.paths, taskId(5)), null);
});
