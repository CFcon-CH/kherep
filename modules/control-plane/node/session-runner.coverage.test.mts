import assert from "node:assert/strict";
import test from "node:test";

import { serviceAdmissionsIdle } from "./service-drain.mts";
import { startTask } from "./session-runner.mts";
import { startArgs, TASK, taskNode, testServiceOwner } from "./task-fixture.mts";
import { readTask } from "./task-records.mts";

for (const failure of [
  { name: "a successful CLI result without a background ID", report: "claude --bg printed no session id: synthetic launch banner",
    persisted: "no session id printed", run: () => "synthetic launch banner\n" },
  { name: "a CLI launch error", report: "synthetic launch unavailable",
    persisted: "synthetic launch unavailable", run: () => { throw new Error("synthetic launch unavailable"); } },
]) {
  test(`a Claude task with ${failure.name} persists failure and never reports a start`, async t => {
    const node = taskNode(t);
    let launches = 0;
    const deps = { ...node.deps(), exec: async (_file: string, args: string[]) => {
      launches++;
      assert.equal(args[0], "--bg", "no listing or follow-up may run without a confirmed short ID");
      assert.equal(readTask(node.paths, TASK)?.state, "started");
      assert.equal(readTask(node.paths, TASK)?.shortId, undefined);
      return failure.run();
    } };
    await assert.rejects(startTask(startArgs(), deps), { message: failure.report });
    const saved = readTask(node.paths, TASK);
    assert.deepEqual([saved?.state, saved?.reason, saved?.sessionId, saved?.shortId],
      ["failed", failure.persisted, undefined, undefined]);
    assert.deepEqual(node.reports(), [{ taskId: TASK, state: "failed", reason: failure.report }]);
    assert.deepEqual(await startTask(startArgs(), deps), { taskId: TASK, state: "failed" });
    assert.equal(launches, 1);
    assert.equal(serviceAdmissionsIdle(node.paths, testServiceOwner), true);
  });
}
