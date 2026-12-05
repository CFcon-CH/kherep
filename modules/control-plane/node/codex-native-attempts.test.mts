import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { nativeQueueGroups, outstandingNativeAttempts, retireNativeQueue } from "./codex-native-attempts.mts";
import { nativeReconcileFixture, OWNER, QUEUE } from "./codex-native-reconcile-fixture.mts";

test("native batch reconciliation accepts reordered IDs and retains mismatched attempts", t => {
  const f = nativeReconcileFixture(t, 3);
  for (const messageId of f.ids) {
    const file = f.attempt(messageId);
    const attempt = JSON.parse(fs.readFileSync(file, "utf8"));
    attempt.groupMessageIds.reverse();
    fs.writeFileSync(file, JSON.stringify(attempt));
  }
  const groups = nativeQueueGroups(f.paths, OWNER);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]!.admissionMessageIds, [...f.ids].sort());
  assert.deepEqual(outstandingNativeAttempts(f.paths, OWNER).sort(), [...f.ids].sort());
  retireNativeQueue(f.paths, groups[0]!);
  assert.deepEqual(nativeQueueGroups(f.paths, OWNER), []);
  assert.deepEqual(outstandingNativeAttempts(f.paths, OWNER), []);
  const file = f.attempt(f.ids[0]!);
  const attempt = JSON.parse(fs.readFileSync(file, "utf8"));
  attempt.groupMessageIds = [f.ids[0]];
  fs.writeFileSync(file, JSON.stringify(attempt));
  assert.deepEqual(outstandingNativeAttempts(f.paths, OWNER), [f.ids[0]]);
});

test("a partial persisted batch cannot certify a smaller queued submission", (t) => {
  const fixture = nativeReconcileFixture(t, 2);
  const [first, missing] = fixture.ids;
  assert.ok(first && missing);
  fs.unlinkSync(fixture.attempt(missing));
  const original = fs.readFileSync(fixture.attempt(first));

  assert.deepEqual(nativeQueueGroups(fixture.paths, OWNER), []);
  assert.deepEqual(outstandingNativeAttempts(fixture.paths, OWNER), [first]);
  assert.deepEqual(fs.readFileSync(fixture.attempt(first)), original);
});

test("a conflicting reconciliation receipt keeps the original attempts fenced", (t) => {
  const fixture = nativeReconcileFixture(t, 2);
  const [binding] = nativeQueueGroups(fixture.paths, OWNER);
  assert.ok(binding);
  retireNativeQueue(fixture.paths, binding);
  assert.deepEqual(outstandingNativeAttempts(fixture.paths, OWNER), []);

  const receipt = path.join(fixture.paths.dir, "codex-native-reconciled", OWNER, `${QUEUE}.json`);
  const changed = JSON.stringify({ ...binding, expectedInput: [] });
  fs.writeFileSync(receipt, changed);
  assert.throws(() => nativeQueueGroups(fixture.paths, OWNER), /conflicting native queue receipt/);
  assert.deepEqual(outstandingNativeAttempts(fixture.paths, OWNER).sort(), [...fixture.ids].sort());
  assert.equal(fs.readFileSync(receipt, "utf8"), changed);
  assert.ok(fixture.ids.every(id => fs.existsSync(fixture.attempt(id))));
});

test("only a recorded pre-submit cancellation clears an unresolved attempt", (t) => {
  const fixture = nativeReconcileFixture(t, 3);
  const states = ["cancelled-before-submit", "attempted", "uncertain"];
  for (const [index, id] of fixture.ids.entries()) {
    const file = fixture.attempt(id);
    const original = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...original, state: states[index], queueId: undefined }));
  }
  assert.deepEqual(nativeQueueGroups(fixture.paths, OWNER), []);
  assert.deepEqual(outstandingNativeAttempts(fixture.paths, OWNER).sort(), fixture.ids.slice(1).sort());
  assert.equal(fs.readdirSync(fixture.dir).length, 3);
});
