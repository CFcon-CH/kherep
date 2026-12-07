import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { taskSessionName } from "../protocol-tasks.mts";
import type { NodePaths } from "./config.mts";
import { localSessionName, readDirectory, writeDirectory } from "./exchange.mts";
import { taskId, taskNode, TASK, T0 } from "./task-fixture.mts";
import {
  listTasks, mappingPending, MAPPING_WINDOW_MS, ownedTaskForSession, readRequest, readTask,
  requestIds, taskForSession, type TaskRecord, writeRequest, writeTask,
} from "./task-records.mts";

const SESSION = "5e55b000-0000-4000-8000-000000000001";
const OTHER_SESSION = "5e55b000-0000-4000-8000-000000000002";
const PEER = "00000000-0000-4000-8000-0000000000bb";
const REQUEST = "09e57000-0000-4000-8000-000000000001";
const OTHER_REQUEST = "09e57000-0000-4000-8000-000000000002";
const STAMP = new Date(T0).toISOString();

function record(cwd: string, id = TASK): TaskRecord {
  return {
    taskId: id, cwd, name: taskSessionName(id), permissionMode: "default", runtime: "codex", state: "running",
    startedAt: STAMP, updatedAt: STAMP, deadline: new Date(T0 + 10 * 60_000).toISOString(),
  };
}

function dispatchedRequest(paths: NodePaths): void {
  writeRequest(paths, {
    requestId: REQUEST, taskId: TASK, nodeId: PEER, title: "Synthetic task request", text: "Review synthetic input",
    directive: "Review only", requirements: { runtime: "codex" }, requestedBy: "synthetic-requester",
    state: "dispatched", createdAt: STAMP,
  });
}

function directory(paths: NodePaths, name?: string): void {
  writeDirectory(paths, {
    nodes: [{ nodeId: PEER, name: "synthetic-peer", status: "online" }],
    sessions: [{ nodeId: PEER, sessionId: SESSION, runtime: "codex", state: "idle", ...(name ? { name } : {}) }],
    fetchedAt: STAMP,
  });
}

test("task listing drops a record removed before its read and keeps the other record", t => {
  const { paths, workspace } = taskNode(t);
  const removed = writeTask(paths, record(workspace), T0);
  const survivor = writeTask(paths, record(workspace, taskId(2)), T0);
  assert.deepEqual(new Set(listTasks(paths)), new Set([removed, survivor]));

  const file = path.join(paths.tasks, `${removed.taskId}.json`);
  const read = fs.readFileSync;
  let removedBeforeRead = false;
  const mocked = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (args[0] === file && !removedBeforeRead) {
      // This is the first read of a path already selected by the real listing.
      fs.unlinkSync(file);
      removedBeforeRead = true;
    }
    return read(...args);
  });
  try {
    assert.deepEqual(listTasks(paths), [survivor]);
    assert.equal(removedBeforeRead, true);
  } finally {
    mocked.mock.restore();
  }
  assert.equal(readTask(paths, removed.taskId), null);
  assert.deepEqual(readTask(paths, survivor.taskId), survivor);
});

test("a broken session index still permits an exact saved task lookup", t => {
  const { paths, workspace } = taskNode(t);
  const saved = writeTask(paths, { ...record(workspace), sessionId: SESSION }, T0);
  fs.writeFileSync(paths.sessions, "{");
  assert.throws(() => localSessionName(paths, SESSION), SyntaxError);
  assert.deepEqual(taskForSession(paths, SESSION), saved);
  assert.equal(taskForSession(paths, OTHER_SESSION), null);
});

test("a missing workspace matches pending mappings by lexical path within the window", t => {
  const { paths, workspace } = taskNode(t);
  const pending = path.join(workspace, "not-created");
  const alternate = pending + path.sep + ".";
  assert.equal(fs.existsSync(pending), false);
  assert.notEqual(alternate, pending);
  assert.equal(path.resolve(alternate), pending);
  writeTask(paths, { ...record(pending), mappingPendingSince: STAMP }, T0);

  assert.equal(mappingPending(paths, alternate, T0), true);
  assert.equal(mappingPending(paths, path.join(workspace, "different"), T0), false);
  assert.equal(mappingPending(paths, alternate, T0 + MAPPING_WINDOW_MS), true);
  assert.equal(mappingPending(paths, alternate, T0 + MAPPING_WINDOW_MS + 1), false);
});

test("owned task lookup waits for an unambiguous directory session name", t => {
  const { paths } = taskNode(t);
  dispatchedRequest(paths);
  assert.equal(fs.existsSync(paths.directory), false);
  assert.equal(ownedTaskForSession(paths, PEER, SESSION), null);

  directory(paths);
  assert.deepEqual(readDirectory(paths)?.sessions, [{ nodeId: PEER, sessionId: SESSION, runtime: "codex", state: "idle" }]);
  assert.equal(ownedTaskForSession(paths, PEER, SESSION), null);

  directory(paths, taskSessionName(TASK));
  assert.equal(ownedTaskForSession(paths, PEER, SESSION), TASK);
});

test("owned task lookup ignores an unrelated request that fails to parse", t => {
  const { paths } = taskNode(t);
  dispatchedRequest(paths);
  directory(paths, taskSessionName(TASK));
  const malformed = path.join(paths.taskRequests, `${OTHER_REQUEST}.json`);
  fs.writeFileSync(malformed, "{");

  assert.deepEqual(new Set(requestIds(paths)), new Set([REQUEST, OTHER_REQUEST]));
  assert.throws(() => readRequest(paths, OTHER_REQUEST), SyntaxError);
  assert.equal(ownedTaskForSession(paths, PEER, SESSION), TASK);
  assert.equal(ownedTaskForSession(paths, PEER, OTHER_SESSION), null);
  assert.equal(fs.readFileSync(malformed, "utf8"), "{");
});
