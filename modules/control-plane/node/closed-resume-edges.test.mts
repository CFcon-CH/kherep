import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { audits, PEER } from "./closed-fixture.mts";
import { deliverToClosed } from "./closed-delivery.mts";
import { resumeClaude, resumeCodex, startIntercom } from "./closed-resume.mts";
import { resumeNode, resumingExec } from "./closed-resume-fault-fixture.mts";
import type { InboxRecord } from "./inbox.mts";
import type { RunnerDeps } from "./session-runner.mts";
import { listTasks, readTask } from "./task-records.mts";

const NO_ID = "resumed without a background line\n";
const target = { sessionId: "1f0e2c9a-6d0b-4c11-9f39-2a77c1d4e8b5", runtime: "claude" as const, cwd: "/synthetic" };

test("a fallback without records, or with a loop-bound record, needs loop resolution and touches nothing", async () => {
  const deps = {} as RunnerDeps;
  assert.equal(await startIntercom(deps, target, [], "default"), "loop-resolution-required");
  const bound = { messageId: "m", from: PEER, binding: {} } as unknown as InboxRecord;
  assert.equal(await startIntercom(deps, target, [bound], "default"), "loop-resolution-required");
});

test("a resume that rejects with a non-Error returns its text as the reason and restores the record", async t => {
  const { node, task } = await resumeNode(t);
  const base = node.deps();
  const exec: RunnerDeps["exec"] = async (file, args, options) => {
    if (args[0] === "--resume") throw "synthetic resume refusal";
    return base.exec!(file, args, options);
  };
  const before = readTask(node.paths, task.taskId);
  assert.equal(await resumeClaude({ ...base, exec }, task, task.cwd, 1, base.now!()), "synthetic resume refusal");
  assert.deepEqual({ ...readTask(node.paths, task.taskId), updatedAt: undefined }, { ...before, updatedAt: undefined });
});

test("a resume that printed no short id restores the record with and without sessions to retire", async t => {
  const { node, task } = await resumeNode(t);
  const { deps } = resumingExec(t, node, { output: NO_ID });
  const variants = [{ ...task, shortId: undefined, retire: undefined },
    { ...task, retire: [{ shortId: "c0ffee99", sessionId: "c0ffee00-0000-4000-8000-000000000099" }] }];
  for (const variant of variants) {
    assert.equal(await resumeClaude(deps, variant, variant.cwd, 1, deps.now!()), "claude --resume printed no session id");
    assert.deepEqual(readTask(node.paths, task.taskId)?.retire, variant.retire);
    assert.equal(readTask(node.paths, task.taskId)?.mappingPendingSince, undefined);
  }
});

test("a Codex resume with no message left to offer starts nothing, with or without a reply command", async t => {
  const { node, task } = await resumeNode(t);
  const base = node.deps();
  let spawned = 0;
  const exec: RunnerDeps["exec"] = async (file, args, options) => { spawned++; return base.exec!(file, args, options); };
  const codex = { ...task, runtime: "codex" as const, sessionId: "0199a000-0000-7000-8000-0000000000ff", name: "synthetic-codex" };
  for (const cli of [undefined, "kherep-node"]) {
    assert.equal(await resumeCodex({ ...base, exec, cli }, codex, codex.cwd, 1, base.now!()), "no message left to offer");
  }
  assert.equal(spawned, 0);
});

test("an unreadable directory leaves the intercom session labelled by the sender's node id", async t => {
  const { node } = await resumeNode(t);
  fs.writeFileSync(node.paths.directory, "{ not json");
  const { deps } = resumingExec(t, node, { output: NO_ID });
  const before = new Set(listTasks(node.paths).map(task => task.taskId));
  await deliverToClosed(deps);
  assert.equal(audits(node).at(-1)?.outcome, "new");
  const started = listTasks(node.paths).filter(task => !before.has(task.taskId));
  assert.equal(started.length, 1);
  assert.equal(started[0]?.label, `intercom: session@${PEER.nodeId.slice(0, 8)}`);
});
