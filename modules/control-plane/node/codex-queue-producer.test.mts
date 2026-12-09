import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { takeTurn, TURN_SPACING_MS } from "./autonomy.mts";
import { codexQueueIdle, pollCodexQueue } from "./codex-queue.mts";
import { nativeAttemptsPath, nativeQueueInput } from "./codex-native-attempts.mts";
import { queueProducerIdentity } from "./codex-queue-context.mts";
import { nativeQueueIdle, scheduleNativeQueue } from "./codex-queue-producer.mts";
import { queueArgs } from "./codex-queue-run.mts";
import { nativeQueueNode as fixture, NATIVE_OWNER as OWNER } from "./codex-queue-producer-fixture.mts";
import { getMessage, getMessageProgress, markOffered, storeMessage } from "./inbox.mts";
import { serviceAdmissionsIdle } from "./service-drain.mts";
import { testServiceOwner, T0 } from "./task-fixture.mts";

test("exact original-owner messages get one native pointer, without offering their content", async (t) => {
  const node = fixture(t);
  const id = node.add();
  await node.poll();
  assert.equal(node.fake.runs().length, 1);
  assert.deepEqual(node.fake.runs()[0]!.argv, ["queue", "--thread", OWNER, "--message", "Kherep: 1 peer message(s) waiting in your inbox."]);
  assert.equal(getMessage(node.paths.inbox, id)?.state, "accepted");
  assert.ok(!JSON.stringify(node.fake.runs()).includes("Public synthetic peer content"));
  const attempt = JSON.parse(fs.readFileSync(path.join(node.paths.dir, "codex-native-attempts", OWNER, `${id}.json`), "utf8"));
  assert.equal(attempt.state, "submitted");
  assert.ok(attempt.queueId);
});

test("repeated polls and new hint generations do not submit the same message again", async (t) => {
  const node = fixture(t);
  node.add();
  await node.poll();
  node.tick(TURN_SPACING_MS + 1);
  await node.poll();
  assert.equal(node.fake.runs().length, 1);
  node.add("Second public message");
  await node.poll();
  assert.equal(node.fake.runs().length, 1, "new IDs wait behind the outstanding owner group");
});

test("a fresh node process preserves the durable native attempt and never repeats it", async (t) => {
  const node = fixture(t);
  node.add();
  await node.poll();
  node.tick(TURN_SPACING_MS + 1);
  const newer = node.add("New arrival before daemon restart");
  const context = path.join(node.root, "public-restart-context.json");
  const deps = node.deps();
  fs.writeFileSync(context, JSON.stringify({ paths: deps.paths, policy: deps.policy,
    now: T0 + TURN_SPACING_MS + 1, file: node.fake.file, home: node.home }));
  const source = `import fs from "node:fs";
    import { pollCodexQueue, codexQueueIdle } from ${JSON.stringify(new URL("./codex-queue.mts", import.meta.url).href)};
    const input = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    pollCodexQueue({ ...input, now: () => input.now, codex: { findCodex: () => input.file, home: input.home } });
    await codexQueueIdle();`;
  execFileSync(process.execPath, ["--input-type=module", "-e", source, context], {
    timeout: 10_000, windowsHide: true, env: { ...process.env, CODEX_HOME: node.home },
  });
  assert.equal(node.fake.runs().length, 1);
});

test("a native success without an exact Queue ID remains uncertain and is not retried", async (t) => {
  const node = fixture(t, "beef0001-0000-7000-8000-000000000001");
  const id = node.add();
  await node.poll();
  node.tick(TURN_SPACING_MS + 1);
  await node.poll();
  assert.equal(node.fake.runs().length, 1);
  assert.equal(getMessage(node.paths.inbox, id)?.state, "accepted");
  const file = path.join(node.paths.dir, "codex-native-attempts", node.owner, `${id}.json`);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).state, "uncertain");
  node.add("New content during uncertain outcome");
  await node.poll();
  assert.equal(node.fake.runs().length, 1);
});

test("an exhausted native budget leaves CP hints working and permits a later first attempt", async (t) => {
  const node = fixture(t);
  const id = node.add();
  takeTurn(node.paths, OWNER, T0);
  await node.poll();
  assert.equal(node.fake.runs().length, 0);
  assert.ok(fs.existsSync(path.join(node.paths.dir, "listeners", `${OWNER}.busy-hint.json`)));
  node.tick(TURN_SPACING_MS + 1);
  await node.poll();
  assert.equal(node.fake.runs().length, 1);
  assert.equal(getMessage(node.paths.inbox, id)?.state, "accepted");
});

test("aliases and already offered messages stay on original CP intake without a native attempt", async (t) => {
  const node = fixture(t);
  node.add("Public alias message", "codex-00000001");
  const id = node.add();
  markOffered(node.paths.inbox, id, T0);
  await node.poll();
  assert.equal(node.fake.runs().length, 0);
});

test("CP publication settles before native executable lookup can block its event-loop lane", async (t) => {
  const node = fixture(t);
  node.add();
  const deps = node.deps();
  deps.codex!.findCodex = () => {
    assert.ok(fs.existsSync(path.join(node.paths.dir, "listeners", `${OWNER}.busy-hint.json`)),
      "publish the CP hint before native lookup");
    return node.fake.file;
  };
  pollCodexQueue(deps);
  await codexQueueIdle();
  assert.equal(node.fake.runs().length, 1);
});

// Issue #429: the native Queue pointer producer is off unless wake.nativeQueue
// is true. The default leaves the CP hint path exactly as it is.
test("the default policy schedules no native Queue pointer while the CP hint still publishes", async (t) => {
  for (const wake of [{}, { nativeQueue: false }]) await t.test(JSON.stringify(wake), async (sub) => {
    const node = fixture(sub);
    const policy = JSON.parse(fs.readFileSync(node.paths.policy, "utf8"));
    policy.wake = { enabled: true, sessions: [OWNER], ...wake };
    fs.writeFileSync(node.paths.policy, JSON.stringify(policy));
    const id = node.add();
    await node.poll();
    assert.equal(node.fake.runs().length, 0);
    assert.ok(fs.existsSync(path.join(node.paths.dir, "listeners", `${OWNER}.busy-hint.json`)));
    assert.equal(getMessage(node.paths.inbox, id)?.state, "accepted");
    const progress = getMessageProgress(node.paths.inbox, id);
    assert.equal(progress?.phase, "waiting");
    assert.equal(progress?.code, "awaiting-user-turn");
    assert.equal(fs.existsSync(path.join(node.paths.dir, "codex-native-attempts")), false);
    assert.equal(fs.existsSync(path.join(node.paths.dir, "listeners", `${OWNER}.turns.json`)), false);
    node.tick(TURN_SPACING_MS + 1);
    await node.poll();
    assert.equal(node.fake.runs().length, 0);
  });
});

test("a pending owner group coalesces newer accepted IDs without changing its immutable submission", async t => {
  const node = fixture(t), first = node.add();
  await node.poll();
  const file = path.join(node.paths.dir, "codex-native-attempts", OWNER, `${first}.json`);
  const before = fs.readFileSync(file, "utf8");
  node.tick(TURN_SPACING_MS + 1);
  const newer = node.add("Newer accepted content");
  await node.poll();
  assert.equal(node.fake.runs().length, 1);
  assert.equal(fs.existsSync(path.join(node.paths.dir, "codex-native-attempts", OWNER, `${newer}.json`)), false);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(getMessage(node.paths.inbox, newer)?.state, "accepted");
});

test("S18: deferred native Queue rechecks revoked policy after the scheduled service lane resumes", { timeout: 10_000 }, async t => {
  const node = fixture(t), id = crypto.randomUUID(), from = { nodeId: crypto.randomUUID(), session: crypto.randomUUID() };
  storeMessage(node.paths.inbox, { messageId: id, from, toSession: OWNER, text: "Synthetic S18 accepted Queue body", createdAt: new Date(T0).toISOString(),
    binding: { version: 1, mode: "exact", from: { sessionId: from.session, runtime: "codex", lifecycleGeneration: null },
      to: { sessionId: OWNER, runtime: "codex", lifecycleGeneration: null }, leaseId: crypto.randomUUID(), localGeneration: null } }, T0);
  const original = getMessage(node.paths.inbox, id), file = path.join(node.paths.inbox, "bound-v1", `${id}.json`), bytes = fs.readFileSync(file);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), deps = node.deps();
  let lookups = 0;
  deps.codex!.findCodex = () => { lookups++; return node.fake.file; };
  t.after(() => resume.resolve());
  deps.codex!.reconcileQueue = async () => { entered.resolve(); await resume.promise; };
  pollCodexQueue(deps);
  await entered.promise;
  assert.equal(serviceAdmissionsIdle(node.paths, testServiceOwner), false, "real reconciliation holds the service admission and serial native lane");
  assert.equal(node.fake.runs().length, 0); assert.equal(lookups, 0);
  const policy = JSON.parse(fs.readFileSync(node.paths.policy, "utf8"));
  delete policy.wake.nativeQueue;
  fs.writeFileSync(node.paths.policy, JSON.stringify(policy));
  resume.resolve();
  await codexQueueIdle();
  assert.deepEqual(node.fake.runs(), []);
  assert.equal(lookups, 1, "the scheduled producer actually resumes before its fresh policy veto");
  assert.equal(fs.existsSync(path.join(node.paths.dir, "codex-native-attempts")), false);
  assert.equal(fs.existsSync(path.join(node.paths.dir, "listeners", `${OWNER}.turns.json`)), false);
  assert.equal(serviceAdmissionsIdle(node.paths, testServiceOwner), true);
  assert.deepEqual(getMessage(node.paths.inbox, id), original);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("a pending producer submits one pointer for duplicated IDs and leaves later intake pending", async (t) => {
  const node = fixture(t);
  const first = node.add("synthetic first message");
  const later = node.add("synthetic later message");
  const queueId = "019d0000-0000-7000-8000-000000000001";
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const launches: string[][] = [];
  const logs: string[] = [];
  const base = node.deps();
  const deps = { ...base, codex: {
    ...base.codex,
    spawn: ((_file: string, args: string[]) => {
      launches.push(args);
      queueMicrotask(() => {
        child.stdout.write(`Queued message ${queueId} for thread ${OWNER}.\n`);
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return child;
    }) as never,
    reconcileQueue: async () => {},
  } };
  const log = (line: string) => logs.push(line);
  scheduleNativeQueue(deps, OWNER, [first, first], undefined, log);
  scheduleNativeQueue(deps, OWNER, [first, later], undefined, log);
  await nativeQueueIdle();

  assert.deepEqual(logs, []);
  assert.equal(launches.length, 1);
  assert.equal(launches[0]?.at(-1), "Kherep: 1 peer message(s) waiting in your inbox.");
  const dir = path.join(node.paths.dir, "codex-native-attempts", OWNER);
  assert.deepEqual(fs.readdirSync(dir), [`${first}.json`]);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, `${first}.json`), "utf8"));
  assert.deepEqual([saved.state, saved.queueId, saved.groupMessageIds], ["submitted", queueId, [first]]);
  assert.equal(getMessage(node.paths.inbox, first)?.state, "accepted");
  assert.equal(getMessage(node.paths.inbox, later)?.state, "accepted");
  assert.deepEqual(node.fake.runs(), []);
});

test("a message offered during claim cancels the whole native batch before submission", async (t) => {
  const node = fixture(t);
  const ids = [node.add(), node.add()];
  const dir = path.join(node.paths.dir, "codex-native-attempts", OWNER);
  const calls: string[] = [];
  const base = node.deps();
  let offered = false;
  const deps = { ...base, now: () => {
    if (!offered && fs.existsSync(path.join(dir, `${ids[1]}.json`))) {
      offered = true;
      markOffered(node.paths.inbox, ids[0]!, T0);
    }
    return T0;
  }, codex: { ...base.codex, spawn: () => assert.fail("a changed batch must never spawn"), reconcileQueue: async () => {} } };
  scheduleNativeQueue(deps, OWNER, ids, undefined, line => calls.push(line));
  await nativeQueueIdle();

  assert.equal(offered, true);
  assert.deepEqual(calls, []);
  for (const id of ids) {
    const saved = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf8"));
    assert.deepEqual([saved.state, saved.groupMessageIds, saved.queueId], ["cancelled-before-submit", ids, undefined]);
  }
  assert.equal(fs.existsSync(path.join(node.paths.dir, "codex-native-pending", `${OWNER}.json`)), false);
  assert.equal(getMessage(node.paths.inbox, ids[0]!)?.state, "offered");
  assert.equal(getMessage(node.paths.inbox, ids[1]!)?.state, "accepted");
});

for (const error of ["EEXIST", "ENOENT"] as const) {
  test(`native claim handles ${error} from its exclusive attempt write without submitting`, async (t) => {
    const node = fixture(t);
    const id = node.add();
    const deps = node.deps();
    const dir = nativeAttemptsPath(node.paths, OWNER);
    const file = path.join(dir, `${id}.json`);
    const reservation = path.join(node.paths.dir, "codex-native-pending", `${OWNER}.json`);
    const prior = error === "EEXIST" ? JSON.stringify({
      version: 1, owner: OWNER, messageId: id, attemptedAt: T0 - 1,
      state: "cancelled-before-submit", producer: queueProducerIdentity(node.fake.file, queueArgs(OWNER, 1), deps),
      groupMessageIds: [id], expectedInput: nativeQueueInput(OWNER, 1),
    }) : undefined;
    const logs: string[] = [];
    let changed = false;

    assert.equal(fs.existsSync(dir), false);
    pollCodexQueue({ ...deps, now: () => {
      // The producer takes its timestamp after filtering out existing attempts.
      if (!changed && fs.existsSync(dir)) {
        assert.deepEqual(fs.readdirSync(dir), []);
        assert.equal(fs.existsSync(reservation), false);
        if (prior !== undefined) fs.writeFileSync(file, prior, { flag: "wx" });
        else fs.rmdirSync(dir);
        changed = true;
      }
      return T0;
    } }, (line) => logs.push(line));
    await codexQueueIdle();

    assert.equal(changed, true);
    assert.deepEqual(node.fake.runs(), []);
    assert.equal(getMessage(node.paths.inbox, id)?.state, "accepted");
    assert.deepEqual(JSON.parse(fs.readFileSync(reservation, "utf8")), { version: 1, owner: OWNER, messageIds: [id] });
    const failures = logs.filter(line => line === "kherep-node: native Codex Queue outcome unavailable; original intake remains pending");
    if (prior !== undefined) {
      assert.equal(fs.readFileSync(file, "utf8"), prior);
      assert.deepEqual(fs.readdirSync(dir), [`${id}.json`]);
      assert.equal(failures.length, 0);
    } else {
      assert.equal(fs.existsSync(dir), false);
      assert.equal(failures.length, 1);
    }
  });
}
