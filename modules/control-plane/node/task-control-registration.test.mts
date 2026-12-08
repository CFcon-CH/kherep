import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import type { TaskControlRegisterBody, TaskControlRegistrationReceiptBody } from "../protocol-task-control.mts";
import type { NodePaths } from "./config.mts";
import { INBOX_RETENTION_MS, markDelivered, readJson, setDeliveryTask, storeMessage } from "./inbox.mts";
import { purgeInbox } from "./inbox-purge.mts";
import {
  ensureDeliveryRegistrations, pendingRegistrations, readRegistrationAuthority, recordRegistrationReceipt,
} from "./task-control-store.mts";
import { taskNode, TASK, T0 } from "./task-fixture.mts";

const OWNER = "00000000-0000-4000-8000-0000000000bb";
const TARGET = "00000000-0000-4000-8000-0000000000aa";
const OTHER = "00000000-0000-4000-8000-0000000000cc";
const FIRST = "40000000-0000-4000-8000-000000000001";
const SECOND = "40000000-0000-4000-8000-000000000002";
type Grant = Extract<TaskControlRegistrationReceiptBody, { ok: true }>;

function register(paths: NodePaths, sourceMessageId: string, owner = OWNER,
  runtime: TaskControlRegisterBody["runtime"] = "codex"): TaskControlRegisterBody {
  storeMessage(paths.inbox, {
    messageId: sourceMessageId, from: { nodeId: owner, session: "owner" }, toSession: "target",
    text: "synthetic task registration", createdAt: new Date(T0).toISOString(),
  }, T0);
  assert.equal(setDeliveryTask(paths.inbox, sourceMessageId, { taskId: TASK, runtime }), true);
  ensureDeliveryRegistrations(paths, T0);
  const body = pendingRegistrations(paths, T0).find(item => item.sourceMessageId === sourceMessageId);
  assert.ok(body);
  return body;
}

function grant(body: TaskControlRegisterBody, ownerNodeId = OWNER, targetNodeId = TARGET): Grant {
  return {
    name: "task.control.registration.receipt", registrationId: body.registrationId, ok: true,
    taskId: body.taskId, ownerNodeId, targetNodeId, runtime: body.runtime,
    origin: { kind: "source-message", sourceMessageId: body.sourceMessageId },
    associationVersion: body.associationVersion, grantVersion: 1,
  };
}

function registrationPath(paths: NodePaths, sourceMessageId: string): string {
  return path.join(paths.taskControl, "registrations", sourceMessageId + ".json");
}

function persistedRegistration(paths: NodePaths, sourceMessageId: string) {
  const record = readJson<{ state: string; retryAt?: string; receipt?: TaskControlRegistrationReceiptBody }>(
    registrationPath(paths, sourceMessageId));
  assert.ok(record);
  return record;
}

const rejectedAssociations: {
  reason: string;
  sourceOwner?: string;
  runtime?: TaskControlRegisterBody["runtime"];
  claimedOwner?: string;
  claimedTarget?: string;
}[] = [
  { reason: "a receipt naming a different sender", claimedOwner: OTHER },
  { reason: "a different task owner", sourceOwner: OTHER },
  { reason: "a different task target", claimedTarget: OTHER },
  { reason: "a different task runtime", runtime: "claude" },
];
for (const { reason, sourceOwner = OWNER, runtime = "codex", claimedOwner = sourceOwner,
  claimedTarget = TARGET } of rejectedAssociations) {
  test(reason + " cannot add a source grant to existing authority", (t) => {
    const { paths } = taskNode(t);
    const first = register(paths, FIRST);
    recordRegistrationReceipt(paths, grant(first), T0 + 1);
    const authority = readRegistrationAuthority(paths, TASK);
    assert.ok(authority);
    assert.deepEqual(Object.keys(authority.sources), [FIRST]);

    const second = register(paths, SECOND, sourceOwner, runtime);
    recordRegistrationReceipt(paths, grant(second, claimedOwner, claimedTarget), T0 + 2);

    assert.equal(persistedRegistration(paths, SECOND).state, "denied");
    assert.deepEqual(pendingRegistrations(paths, T0 + 2), []);
    assert.deepEqual(readRegistrationAuthority(paths, TASK), authority);
  });
}

test("a receipt after normal inbox retention cannot create a grant for the missing source", (t) => {
  const { paths } = taskNode(t);
  const body = register(paths, FIRST);
  assert.ok(markDelivered(paths.inbox, FIRST));
  const late = T0 + 2 * INBOX_RETENTION_MS + 1;
  assert.equal(purgeInbox(paths.inbox, late), 1);

  recordRegistrationReceipt(paths, grant(body), late);

  assert.equal(persistedRegistration(paths, FIRST).state, "denied");
  assert.deepEqual(pendingRegistrations(paths, late), []);
  assert.equal(readRegistrationAuthority(paths, TASK), null);
});

for (const [grantVersion, state] of [[1, "registered"], [2, "denied"]] as const) {
  test("a pending registration with persisted authority settles as " + state + " on replay", (t) => {
    const { paths } = taskNode(t);
    const body = register(paths, FIRST);
    const file = registrationPath(paths, FIRST);
    const pending = fs.readFileSync(file);
    recordRegistrationReceipt(paths, grant(body), T0 + 1);
    assert.equal(persistedRegistration(paths, FIRST).state, "registered");
    const authority = readRegistrationAuthority(paths, TASK);
    assert.ok(authority);
    assert.deepEqual(authority.sources[FIRST], { grantVersion: 1, associationVersion: body.associationVersion });

    // The authority write precedes settlement. Restore the original pending
    // bytes to represent an interruption between the two writes.
    fs.writeFileSync(file, pending);
    assert.deepEqual(pendingRegistrations(paths, T0 + 2), [body]);
    recordRegistrationReceipt(paths, { ...grant(body), grantVersion }, T0 + 2);

    assert.equal(persistedRegistration(paths, FIRST).state, state);
    assert.deepEqual(pendingRegistrations(paths, T0 + 2), []);
    assert.deepEqual(readRegistrationAuthority(paths, TASK), authority);
  });
}

test("a nonretryable denial stays settled after the retry interval and a delivery scan", (t) => {
  const { paths } = taskNode(t);
  const body = register(paths, FIRST);
  const denial: TaskControlRegistrationReceiptBody = {
    name: "task.control.registration.receipt", registrationId: body.registrationId, ok: false, errorCode: "foreign_owner",
  };
  recordRegistrationReceipt(paths, denial, T0 + 1);

  const settled = persistedRegistration(paths, FIRST);
  assert.equal(settled.state, "denied");
  assert.equal(settled.retryAt, undefined);
  assert.deepEqual(settled.receipt, denial);
  const later = T0 + 60_000;
  ensureDeliveryRegistrations(paths, later);
  assert.deepEqual(pendingRegistrations(paths, later), []);
  assert.deepEqual(persistedRegistration(paths, FIRST), settled);
  assert.equal(readRegistrationAuthority(paths, TASK), null);
});

test("one damaged registration record does not suppress a different pending registration", (t) => {
  const { paths } = taskNode(t);
  register(paths, FIRST);
  const healthy = register(paths, SECOND);
  const file = registrationPath(paths, FIRST);
  fs.writeFileSync(file, "{");

  assert.deepEqual(pendingRegistrations(paths, T0), [healthy]);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});
