import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { listenerDir } from "./autonomy.mts";
import { readBusyAdmission } from "./codex-busy-admission.mts";
import { codexNode } from "./codex-fixture.mts";
import { listQueueBindings } from "./codex-queue-binding.mts";
import { codexQueueIdle, pollCodexQueue } from "./codex-queue.mts";
import { recordCodexSession } from "./codex-sessions.mts";
import { getMessage, getMessageProgress, markOffered, setMessageProgress, storeMessage } from "./inbox.mts";
import { T0 } from "./task-fixture.mts";

const OWNER = "01a0db01-0000-7000-8000-000000000001";
const NO_ID_OWNER = "beef0001-0000-7000-8000-000000000001";
const PEER = { nodeId: "00000000-0000-4000-8000-0000000000bb", session: "peer" };

async function admitted(t: test.TestContext, owner: string) {
  const node = codexNode(t, {}, { findCodex: () => null });
  const policy = JSON.parse(fs.readFileSync(node.paths.policy, "utf8"));
  policy.wake = { enabled: true, sessions: [owner] };
  fs.writeFileSync(node.paths.policy, JSON.stringify(policy));
  recordCodexSession(node.paths, owner, node.workspace, T0, "default");
  const messageId = owner === OWNER ? "9e570001-0000-4000-8000-000000000000" : "9e570002-0000-4000-8000-000000000000";
  storeMessage(node.paths.inbox, { messageId, from: PEER, toSession: owner, text: "x", createdAt: new Date(T0).toISOString() }, T0);
  pollCodexQueue(node.deps());
  await codexQueueIdle();
  return { node, messageId };
}

test("CP admission keeps complete IDs without creating native bindings", async (t) => {
  const { node, messageId } = await admitted(t, OWNER);
  const bindings = listQueueBindings(node.paths);
  assert.deepEqual(bindings, []);
  const admission = JSON.parse(fs.readFileSync(`${listenerDir(node.paths)}/${OWNER}.busy-admission.json`, "utf8"));
  assert.deepEqual(admission.messageIds, [messageId]);
  assert.deepEqual(node.runs(), []);
  assert.equal(getMessage(node.paths.inbox, messageId)?.state, "accepted");
});

test("CP publication is admitted once without any native queue id", async (t) => {
  const { node, messageId } = await admitted(t, NO_ID_OWNER);
  assert.deepEqual(listQueueBindings(node.paths), []);
  assert.equal(getMessage(node.paths.inbox, messageId)?.state, "accepted");
  const admission = JSON.parse(fs.readFileSync(`${listenerDir(node.paths)}/${NO_ID_OWNER}.busy-admission.json`, "utf8"));
  assert.ok(admission.messageIds.includes(messageId));
  assert.equal(fs.existsSync(`${listenerDir(node.paths)}/${NO_ID_OWNER}.queued.json`), false);
  pollCodexQueue(node.deps());
  await codexQueueIdle();
  assert.equal(getMessage(node.paths.inbox, messageId)?.state, "accepted");
});

test("a new hint generation preserves a failed offered message and publishes only the new intake", async (t) => {
  const { node, messageId } = await admitted(t, OWNER);
  const first = readBusyAdmission(node.paths, OWNER);
  assert.ok(first);
  markOffered(node.paths.inbox, messageId, T0);
  const failure = setMessageProgress(node.paths.inbox, messageId, "failed", "wake-failed", T0);
  assert.ok(failure);
  const nextId = "9e570003-0000-4000-8000-000000000000";
  const now = T0 + 1;
  node.tick(1);
  storeMessage(node.paths.inbox, { messageId: nextId, from: PEER, toSession: OWNER,
    text: "synthetic new intake", createdAt: new Date(now).toISOString() }, now);

  const deps = node.deps({ home: node.root, loadedThreads: async () => new Set<string>() });
  pollCodexQueue(deps);
  pollCodexQueue(deps);
  await codexQueueIdle();

  const next = readBusyAdmission(node.paths, OWNER);
  assert.ok(next);
  assert.notEqual(next.ticket.generation, first.ticket.generation);
  assert.deepEqual(next.ticket.messages, [{ messageId: nextId, toSession: OWNER }]);
  assert.equal(next.publishedAt, now);
  assert.deepEqual(getMessageProgress(node.paths.inbox, messageId), failure);
  assert.equal(getMessage(node.paths.inbox, messageId)?.state, "offered");
  assert.equal(getMessage(node.paths.inbox, nextId)?.state, "accepted");
  assert.deepEqual(node.runs(), []);
});
