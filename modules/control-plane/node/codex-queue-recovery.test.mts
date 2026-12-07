import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { listenerDir } from "./autonomy.mts";
import { readBusyAdmission } from "./codex-busy-admission.mts";
import { BUSY_HINT_RECOVERY_MS, codexQueueIdle, pollCodexQueue } from "./codex-queue.mts";
import { CODEX_ACTIVE_MS, recordCodexSession } from "./codex-sessions.mts";
import { getMessage, getMessageDiagnostic, getMessageProgress, storeMessage } from "./inbox.mts";
import { fixtureEvidence, publishSynthetic } from "./session-authority-fixture.mts";
import type { RunnerDeps } from "./session-runner.mts";
import { T0, taskNode } from "./task-fixture.mts";

const OWNER = "01a0db74-0000-7000-8000-000000000021";
const MESSAGE = "9e570021-0000-4000-8000-000000000001";
const PEER = { nodeId: "00000000-0000-4000-8000-0000000000bb", session: "synthetic-peer" };
const WAKE = { enabled: true, sessions: [OWNER], nativeQueue: false };

function fixture(t: test.TestContext, seenAt = T0) {
  const node = taskNode(t, { runtimes: ["codex"] }, { wake: WAKE });
  const home = path.join(node.root, "synthetic-codex-home");
  const listener = listenerDir(node.paths);
  const admissionFile = path.join(listener, `${OWNER}.busy-admission.json`);
  const ticketFile = path.join(listener, `${OWNER}.busy-hint.json`);
  const originalPolicy = fs.readFileSync(node.paths.policy);
  const log: string[] = [];
  recordCodexSession(node.paths, OWNER, node.workspace, seenAt, "default");
  const original = storeMessage(node.paths.inbox, {
    messageId: MESSAGE, toSession: OWNER, from: PEER,
    text: "Synthetic queued message", createdAt: new Date(T0).toISOString(),
  }, T0);

  function start(inbox?: RunnerDeps["inbox"]): void {
    pollCodexQueue({
      ...node.deps(), inbox,
      codex: {
        home,
        loadedThreads: async () => new Set<string>(),
        findCodex: () => assert.fail("native queue must stay disabled"),
        reconcileQueue: async () => {},
      },
    }, line => log.push(line));
  }

  async function poll(inbox?: RunnerDeps["inbox"]): Promise<void> {
    start(inbox);
    await codexQueueIdle();
  }

  function admission() {
    const result = readBusyAdmission(node.paths, OWNER);
    assert.ok(result);
    return result;
  }

  function disableWake(): void {
    const policy = JSON.parse(originalPolicy.toString("utf8"));
    fs.writeFileSync(node.paths.policy, JSON.stringify({ ...policy, wake: { ...WAKE, enabled: false } }));
  }

  function assertPending(): void {
    assert.deepEqual(getMessage(node.paths.inbox, MESSAGE), original);
    assert.deepEqual(node.calls, []);
  }

  return {
    ...node, originalPolicy, original, log, admissionFile, ticketFile,
    start, poll, admission, assertPending, disableWake,
  };
}

function failAdmissionRename(t: test.TestContext, file: string) {
  const rename = fs.renameSync;
  const dir = path.dirname(file);
  const tempPrefix = `.${path.basename(file)}.`;
  let count = 0;
  const fault = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === file && typeof from === "string" && path.dirname(from) === dir
      && path.basename(from).startsWith(tempPrefix) && path.extname(from) === ".tmp") {
      count++;
      throw Object.assign(new Error("synthetic admission write failed"), { code: "EIO" });
    }
    rename(from, to);
  });
  return { calls: () => count, restore: () => fault.mock.restore() };
}

test("published legacy metadata retains its original one-time recovery window", async t => {
  const node = fixture(t);
  await node.poll();
  const first = node.admission();
  assert.equal(first.publishedAt, T0);
  assert.deepEqual(first.messageIds, [MESSAGE]);

  // Older on-disk admissions carry a publication time without per-message recovery.
  const legacy = { ...first };
  delete legacy.recovery;
  fs.writeFileSync(node.admissionFile, JSON.stringify(legacy));
  assert.equal(node.admission().recovery, undefined);
  const ticketBeforeRecovery = fs.readFileSync(node.ticketFile);

  node.tick(BUSY_HINT_RECOVERY_MS - 1);
  await node.poll();
  assert.deepEqual(fs.readFileSync(node.ticketFile), ticketBeforeRecovery);

  node.tick(1);
  await node.poll();
  const recovered = node.admission();
  assert.notEqual(recovered.ticket.generation, first.ticket.generation);
  assert.deepEqual(recovered.ticket.messages, [{ messageId: MESSAGE, toSession: OWNER }]);
  assert.deepEqual(recovered.recovery, [{
    messageId: MESSAGE, firstPublishedAt: T0,
    lastPublishedAt: T0 + BUSY_HINT_RECOVERY_MS, fastRecovered: true,
  }]);
  const ticketAfterRecovery = fs.readFileSync(node.ticketFile);
  node.tick(BUSY_HINT_RECOVERY_MS);
  await node.poll();
  assert.deepEqual(fs.readFileSync(node.ticketFile), ticketAfterRecovery);
  node.assertPending();
});

test("policy invalidation survives a failed admission write", async t => {
  const node = fixture(t);
  await node.poll();
  const first = node.admission();
  const persisted = fs.readFileSync(node.admissionFile);
  const previousTicket = fs.readFileSync(node.ticketFile);
  node.disableWake();
  const fault = failAdmissionRename(t, node.admissionFile);
  try {
    await node.poll();
    assert.equal(fault.calls(), 1);
    assert.deepEqual(fs.readFileSync(node.admissionFile), persisted);
    assert.deepEqual(fs.readFileSync(node.ticketFile), previousTicket);
    assert.equal(node.admission().ticket.generation, first.ticket.generation);
    assert.equal(node.admission().invalidated, true);
    assert.equal(getMessageProgress(node.paths.inbox, MESSAGE)?.code, "wake-disabled");
    node.assertPending();
  } finally {
    fault.restore();
  }

  fs.writeFileSync(node.paths.policy, node.originalPolicy);
  node.tick(1);
  await node.poll();
  assert.notEqual(node.admission().ticket.generation, first.ticket.generation);
  assert.equal(node.admission().publishedAt, T0 + 1);
  node.assertPending();
});

test("a queued hint remains invalidated when recheck metadata cannot be written", async t => {
  const node = fixture(t);
  node.start();
  const first = node.admission();
  assert.equal(first.publishedAt, undefined);
  const persisted = fs.readFileSync(node.admissionFile);
  node.disableWake();
  const fault = failAdmissionRename(t, node.admissionFile);
  try {
    await codexQueueIdle();
    assert.equal(fault.calls(), 1);
    assert.deepEqual(fs.readFileSync(node.admissionFile), persisted);
    assert.equal(fs.existsSync(node.ticketFile), false);
    assert.equal(node.admission().ticket.generation, first.ticket.generation);
    assert.equal(node.admission().invalidated, true);
    const diagnostic = getMessageDiagnostic(node.paths.inbox, MESSAGE);
    assert.ok(diagnostic?.kind === "blocker");
    assert.equal(diagnostic.code, "hint-invalidated");
    node.assertPending();
  } finally {
    fault.restore();
  }

  fs.writeFileSync(node.paths.policy, node.originalPolicy);
  node.tick(1);
  await node.poll();
  assert.notEqual(node.admission().ticket.generation, first.ticket.generation);
  assert.equal(node.admission().publishedAt, T0 + 1);
  node.assertPending();
});

test("a parked record that becomes unreadable remains pending and its status recovers", async t => {
  const node = fixture(t, T0 - CODEX_ACTIVE_MS - 1);
  const target = { runtime: "codex", sessionId: OWNER };
  publishSynthetic(node.paths, [fixtureEvidence(target, "running", T0)], T0, [{ ...target, state: "running" }], node.livenessAuthority);
  const indexedInbox = () => [node.original];
  const recordFile = path.join(node.paths.inbox, `${MESSAGE}.json`);
  const backup = path.join(node.root, "parked-record-backup.json");
  fs.renameSync(recordFile, backup);
  fs.mkdirSync(recordFile);
  try {
    await node.poll(indexedInbox);
    assert.equal(node.log.length, 1);
    assert.match(node.log[0]!, /^kherep-node: could not mark held Codex sessions:/);
    assert.equal(fs.existsSync(node.admissionFile), false);
    assert.equal(fs.existsSync(node.ticketFile), false);
    assert.deepEqual(node.calls, []);
  } finally {
    fs.rmdirSync(recordFile);
    fs.renameSync(backup, recordFile);
  }

  await node.poll(indexedInbox);
  const progress = getMessageProgress(node.paths.inbox, MESSAGE);
  assert.equal(progress?.phase, "waiting");
  assert.equal(progress?.code, "awaiting-user-turn");
  const diagnostic = getMessageDiagnostic(node.paths.inbox, MESSAGE);
  assert.ok(diagnostic?.kind === "blocker");
  assert.equal(diagnostic.code, "target-not-idle");
  assert.equal(diagnostic?.observedState, "running");
  await node.poll(indexedInbox);
  assert.deepEqual(getMessageProgress(node.paths.inbox, MESSAGE), progress);
  assert.equal(node.log.length, 1);
  assert.equal(fs.existsSync(node.ticketFile), false);
  node.assertPending();
});
