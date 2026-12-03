import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { codexQueueIdle, pollCodexQueue } from "./codex-queue.mts";
import { nativeAttemptDir } from "./codex-queue-producer.mts";
import { nativeQueueNode } from "./codex-queue-producer-fixture.mts";
import { recordCodexSession } from "./codex-sessions.mts";
import { getMessage } from "./inbox.mts";
import { T0 } from "./task-fixture.mts";

// The automatic App grant and the late rechecks of one native Queue attempt.

const OTHER = "01a0db01-0000-7000-8000-0000000000a2";
type Node = ReturnType<typeof nativeQueueNode>;

function appRollout(node: Node, sessionId: string): void {
  const dir = path.join(node.home, "sessions", "2026", "10", "14");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-${sessionId}.jsonl`), JSON.stringify({ type: "session_meta",
    payload: { id: sessionId, originator: "Codex Desktop", source: "vscode" } }) + "\n");
}

function appNode(t: test.TestContext): Node {
  const node = nativeQueueNode(t);
  const policy = JSON.parse(fs.readFileSync(node.paths.policy, "utf8"));
  policy.wake = { enabled: true, sessions: [], codexApp: true, nativeQueue: true };
  fs.writeFileSync(node.paths.policy, JSON.stringify(policy));
  appRollout(node, node.owner);
  return node;
}

test("the automatic App grant submits for the one current app session without a TUI marker", async (t) => {
  const node = appNode(t);
  const id = node.add();
  await node.poll();
  assert.equal(node.fake.runs().length, 1);
  assert.ok(fs.existsSync(path.join(nativeAttemptDir(node.deps(), node.owner), `${id}.json`)));
});

test("a second current app session appearing after scheduling withdraws the App grant", async (t) => {
  const node = appNode(t);
  const id = node.add();
  pollCodexQueue(node.deps());
  recordCodexSession(node.paths, OTHER, node.workspace, T0, "default");
  appRollout(node, OTHER);
  await codexQueueIdle();
  assert.equal(node.fake.runs().length, 0);
  assert.equal(getMessage(node.paths.inbox, id)?.state, "accepted");
});

test("an admission lost between claim and submission cancels the claimed attempt", async (t) => {
  const node = nativeQueueNode(t);
  const id = node.add();
  const base = node.deps();
  const claim = path.join(nativeAttemptDir(base, node.owner), `${id}.json`);
  // Once the attempt is claimed on disk, the clock is a year later: the recheck before submission fails.
  const now = () => fs.existsSync(claim) ? T0 + 365 * 24 * 60 * 60_000 : base.now!();
  pollCodexQueue({ ...base, now });
  await codexQueueIdle();
  assert.equal(node.fake.runs().length, 0);
  const attempt = JSON.parse(fs.readFileSync(claim, "utf8"));
  assert.equal(attempt.state, "cancelled-before-submit");
  assert.equal(getMessage(node.paths.inbox, id)?.state, "accepted");
});

test("an unreadable attempt store leaves a refusal unrecorded and the message accepted", async (t) => {
  const node = nativeQueueNode(t);
  const id = node.add();
  const dir = nativeAttemptDir(node.deps(), node.owner);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(dir, "not a directory");
  const base = node.deps();
  pollCodexQueue({ ...base, codex: { ...base.codex, findCodex: () => null } });
  await codexQueueIdle();
  assert.equal(node.fake.runs().length, 0);
  assert.equal(getMessage(node.paths.inbox, id)?.state, "accepted");
});
