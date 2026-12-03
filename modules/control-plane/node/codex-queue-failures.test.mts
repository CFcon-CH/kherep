import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { codexNode } from "./codex-fixture.mts";
import { codexQueueIdle, pollCodexQueue } from "./codex-queue.mts";
import { recordCodexSession } from "./codex-sessions.mts";
import { progressFileOf, storeMessage } from "./inbox.mts";
import { T0 } from "./task-fixture.mts";

// Fail-soft branches of one queue poll: each failing read is logged and the
// poll ends or continues without starting anything.

const SID = "01a0db01-0000-7000-8000-0000000000f1";
const PEER = { nodeId: "00000000-0000-4000-8000-0000000000bb", session: "claude-peer-session" };
type Node = ReturnType<typeof codexNode>;

function node(t: test.TestContext, wake = true): Node {
  const created = codexNode(t, {}, { findCodex: () => null });
  if (wake) {
    const policy = JSON.parse(fs.readFileSync(created.paths.policy, "utf8")) as Record<string, unknown>;
    policy.wake = { enabled: true, sessions: [SID] };
    fs.writeFileSync(created.paths.policy, JSON.stringify(policy));
  }
  return created;
}

function deliver(target: Node, id: string, toSession = SID): void {
  storeMessage(target.paths.inbox, { messageId: id, from: PEER, toSession, text: "x", createdAt: new Date(T0).toISOString() }, T0, 0);
}

async function poll(target: Node, extra: Record<string, unknown> = {}): Promise<string[]> {
  const lines: string[] = [];
  pollCodexQueue({ ...target.deps(), ...extra }, line => { lines.push(line); });
  await codexQueueIdle();
  return lines;
}

test("a failing relay bookkeeping pass is logged and the poll continues", async (t) => {
  const target = node(t);
  fs.mkdirSync(target.paths.inbox, { recursive: true });
  fs.writeFileSync(path.join(target.paths.inbox, "proxied"), "not a directory");
  const lines = await poll(target);
  assert.ok(lines.some(line => line.includes("Codex fork relay bookkeeping failed")), lines.join("\n"));
});

test("an unreadable Codex session directory ends the poll with one log line", async (t) => {
  const target = node(t);
  fs.mkdirSync(path.dirname(target.paths.codexSessions), { recursive: true });
  fs.writeFileSync(target.paths.codexSessions, "not a directory");
  const lines = await poll(target);
  assert.deepEqual(lines.filter(line => line.includes("could not list Codex sessions")).length, 1, lines.join("\n"));
});

test("a failing Inbox scan ends the poll with one log line", async (t) => {
  const target = node(t);
  recordCodexSession(target.paths, SID, target.workspace, T0, "default");
  const lines = await poll(target, { inbox: () => { throw new Error("synthetic inbox failure"); } });
  assert.ok(lines.some(line => line.includes("could not scan Codex Inbox: synthetic inbox failure")), lines.join("\n"));
});

test("an unreadable session listing is logged while a held target is looked up", async (t) => {
  const target = node(t);
  deliver(target, "9e570001-0000-4000-8000-0000000000f1", "01a0db01-0000-7000-8000-0000000000f2");
  fs.writeFileSync(target.paths.sessions, "{not json");
  const lines = await poll(target);
  assert.ok(lines.some(line => line.includes("could not list held Codex sessions")), lines.join("\n"));
});

test("a failure while one session is woken is logged and does not stop the poll", async (t) => {
  const target = node(t, false);
  recordCodexSession(target.paths, SID, target.workspace, T0, "default");
  const id = "9e570002-0000-4000-8000-0000000000f1";
  deliver(target, id);
  fs.mkdirSync(progressFileOf(target.paths.inbox, id), { recursive: true }); // the progress write fails
  const lines = await poll(target);
  assert.ok(lines.some(line => line.includes(`could not wake Codex session ${SID}`)), lines.join("\n"));
});
