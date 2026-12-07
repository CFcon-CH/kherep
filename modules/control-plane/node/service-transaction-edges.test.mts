import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { candidateFile, drainFile, failedUpgrade, receiptFile, secondCall } from "./service-candidate-fixture.mts";
import { activateManagedService, readServiceReceipt } from "./service-transaction.mts";
import { seedManaged, setup, source } from "./service-transaction-fixture.mts";

type Harness = ReturnType<typeof setup>;
const adopt = { adopt: true, explicitServiceName: true };
const untouched = (h: Harness) => {
  assert.equal(h.adapter.events.includes("stop"), false);
  assert.equal(h.adapter.events.some(event => event.startsWith("write:")), false);
};

test("install and upgrade refuse the wrong receipt state and a foreign binding before any mutation", async t => {
  const fresh = setup(t);
  await assert.rejects(activateManagedService({ mode: "upgrade", binding: fresh.candidate }, fresh.deps), /receipt is missing/);
  untouched(fresh);
  const managed = setup(t);
  seedManaged(managed);
  await assert.rejects(activateManagedService({ mode: "install", binding: managed.candidate, ...adopt }, managed.deps), /already managed/);
  await assert.rejects(activateManagedService({ mode: "upgrade", binding: { ...managed.candidate, serviceName: "OtherNode" } }, managed.deps),
    /binding does not match the receipt/);
  untouched(managed);
});

test("an unknown running state or a live daemon beside a stopped service refuses before any mutation", async t => {
  const unknown = setup(t);
  unknown.adapter.snapshot!.running = "unknown";
  await assert.rejects(activateManagedService({ mode: "install", binding: unknown.candidate, ...adopt }, unknown.deps),
    /running state is unknown/);
  const stopped = setup(t);
  stopped.adapter.snapshot!.running = false;
  await assert.rejects(activateManagedService({ mode: "install", binding: stopped.candidate, ...adopt }, stopped.deps),
    /live daemon remains outside the stopped selected service/);
  untouched(unknown);
  untouched(stopped);
});

test("a managed upgrade refuses a missing or drifted definition", async t => {
  const missing = setup(t);
  seedManaged(missing);
  missing.adapter.snapshot = null;
  missing.adapter.oldPidAlive = false;
  await assert.rejects(activateManagedService({ mode: "upgrade", binding: missing.candidate }, missing.deps), /definition is missing/);
  const drifted = setup(t);
  seedManaged(drifted);
  drifted.adapter.snapshot!.definition = Buffer.from("DRIFTED_XML");
  await assert.rejects(activateManagedService({ mode: "upgrade", binding: drifted.candidate }, drifted.deps), /drifted from its receipt/);
  untouched(missing);
  untouched(drifted);
});

test("an existing unmanaged service needs both --adopt and an explicit service name", async t => {
  const h = setup(t);
  await assert.rejects(activateManagedService({ mode: "install", binding: h.candidate }, h.deps), /explicit --service-name and --adopt/);
  await assert.rejects(activateManagedService({ mode: "install", binding: h.candidate, adopt: true }, h.deps),
    /explicit --service-name and --adopt/);
  untouched(h);
});

test("legacy Windows adoption needs the task's log path and a recorded source that matches the native one", async t => {
  const noLog = setup(t);
  noLog.adapter.adoptedLogFile = undefined;
  await assert.rejects(activateManagedService({ mode: "install", binding: noLog.candidate, ...adopt }, noLog.deps),
    /legacy log path is unavailable/);
  const foreign = setup(t);
  foreign.adapter.state = { ...foreign.adapter.state!, source: source(path.join(foreign.paths.dir, "other-pin"), "c") };
  await assert.rejects(activateManagedService({ mode: "install", binding: foreign.candidate, ...adopt }, foreign.deps),
    /legacy native source root does not match recorded daemon source/);
  untouched(noLog);
  untouched(foreign);
});

test("a running service must own a connected recorded daemon, or pass the stop preflight when the daemon is gone", async t => {
  const unrecorded = setup(t);
  unrecorded.adapter.state = null;
  await assert.rejects(activateManagedService({ mode: "install", binding: unrecorded.candidate, ...adopt }, unrecorded.deps),
    /does not own the recorded daemon/);
  const disconnected = setup(t);
  disconnected.adapter.state = { ...disconnected.adapter.state!, disconnectedAt: "2026-10-14T10:00:05.000Z" };
  await assert.rejects(activateManagedService({ mode: "install", binding: disconnected.candidate, ...adopt }, disconnected.deps),
    /does not own the recorded daemon/);
  const gone = setup(t);
  gone.adapter.oldPidAlive = false;
  gone.adapter.descendants = 1;
  await assert.rejects(activateManagedService({ mode: "install", binding: gone.candidate, ...adopt }, gone.deps),
    /does not own the recorded daemon/);
  assert.deepEqual(gone.adapter.events, ["preflight:41"]);
  for (const h of [unrecorded, disconnected, gone]) untouched(h);
});

test("a fresh service whose definition vanishes after the write is removed and reported at the verify stage", async t => {
  const h = setup(t);
  h.adapter.snapshot = null;
  h.adapter.oldPidAlive = false;
  h.adapter.write = async () => { h.adapter.events.push("write:vanished"); h.adapter.snapshot = null; };
  await assert.rejects(activateManagedService({ mode: "install", binding: h.candidate }, h.deps),
    (error: Error & { code?: string; stage?: string; recovery?: string }) =>
      error.code === "SERVICE_ACTIVATION_FAILED" && error.stage === "verify" && error.recovery === "restored");
  assert.equal(readServiceReceipt(h.paths), null);
  assert.equal(h.adapter.events.includes("start:null"), false);
});

test("a definition changed after health is preserved without an activation receipt", async t => {
  const h = setup(t);
  seedManaged(h);
  const previous = await h.adapter.read();
  assert.ok(previous);
  const receipt = fs.readFileSync(receiptFile(h));
  const foreignDefinition = Buffer.from("UPDATED_AFTER_HEALTH_XML");
  const read = h.adapter.read.bind(h.adapter);
  let changedAfterHealth = false;
  h.adapter.read = async () => {
    if (!changedAfterHealth && h.adapter.events.includes(`owned:${h.adapter.candidatePid}`)) {
      const native = h.adapter.snapshot;
      assert.ok(native?.running === true);
      native.definition = foreignDefinition;
      changedAfterHealth = true;
    }
    return read();
  };

  await assert.rejects(activateManagedService({ mode: "upgrade", binding: h.candidate }, h.deps), {
    code: "SERVICE_ACTIVATION_FAILED",
    stage: "settle",
    recovery: "unknown",
    blocker: "RECOVERY_SERVICE_CHANGED",
    message: "managed service definition changed during activation",
  });

  assert.equal(changedAfterHealth, true);
  assert.deepEqual(h.adapter.snapshot, {
    definition: foreignDefinition, security: previous.security, running: true, pid: h.adapter.candidatePid,
  });
  assert.deepEqual(h.adapter.events.filter(event => event.startsWith("write:")), [`write:${h.adapter.candidateDefinition}`]);
  assert.equal(h.adapter.stopCalls.length, 1, "recovery must leave the changed service running");
  assert.deepEqual(fs.readFileSync(receiptFile(h)), receipt);
  assert.equal(fs.existsSync(candidateFile(h)), true);
  assert.equal(fs.existsSync(drainFile(h)), true);
});

test("uncertain recovery restores the exact pending candidate after restoring its native definition", async t => {
  const { h } = await failedUpgrade(t);
  const previous = await h.adapter.read();
  assert.ok(previous);
  const candidate = fs.readFileSync(candidateFile(h));
  const receipt = fs.readFileSync(receiptFile(h));
  const deps = secondCall(h);
  const start = h.adapter.events.length;
  h.adapter.candidateDefinition = "RETRY_NATIVE_DEFINITION";
  h.adapter.failCandidateStart = true;

  await assert.rejects(activateManagedService({ mode: "upgrade", binding: h.candidate }, deps), {
    code: "SERVICE_ACTIVATION_FAILED",
    stage: "start",
    recovery: "unknown",
    blocker: "RECOVERY_STEP_FAILED",
    message: "synthetic start failure",
    writeAttempted: true,
    drainRetained: true,
  });

  assert.deepEqual(await h.adapter.read(), {
    definition: previous.definition, security: previous.security, running: false,
  });
  const priorDefinition = previous.definition.toString();
  assert.deepEqual(h.adapter.events.slice(start).filter(event => /^(write|start):/.test(event)), [
    "write:RETRY_NATIVE_DEFINITION", "start:RETRY_NATIVE_DEFINITION",
    "write:" + priorDefinition, "start:" + priorDefinition,
  ]);
  assert.deepEqual(fs.readFileSync(candidateFile(h)), candidate);
  assert.deepEqual(fs.readFileSync(receiptFile(h)), receipt);
  assert.equal(fs.existsSync(drainFile(h)), true);
});

const ownerRechecks = [
  { change: "daemon generation before preflight", refusal: /recorded daemon changed before/, preflights: 0 },
  { change: "daemon generation after preflight", refusal: /recorded daemon ownership changed before/, preflights: 1 },
  { change: "process ownership after preflight", refusal: /recorded daemon ownership changed before/, preflights: 1 },
  { change: "remaining descendants after daemon exit", refusal: /STOP_BLOCKED_NATIVE_DESCENDANTS/, preflights: 2 },
] as const;

for (const { change, refusal, preflights } of ownerRechecks) {
  test(`upgrade rechecks ${change} before stopping the prior service`, async t => {
    const h = setup(t);
    seedManaged(h);
    const receipt = fs.readFileSync(receiptFile(h));
    const native = await h.adapter.read();
    const newerGeneration = () => {
      h.adapter.state = { ...h.adapter.state!, startedAt: "2026-10-14T10:01:00.000Z" };
    };
    if (change === "daemon generation before preflight") {
      const ownsProcess = h.adapter.processOwned.bind(h.adapter);
      h.adapter.processOwned = async (...args) => {
        const owned = await ownsProcess(...args);
        newerGeneration();
        return owned;
      };
    } else {
      const preflight = h.adapter.preflightStop.bind(h.adapter);
      h.adapter.preflightStop = async (...args) => {
        await preflight(...args);
        if (change === "daemon generation after preflight") newerGeneration();
        else if (change === "process ownership after preflight") h.adapter.owned = false;
        else { h.adapter.oldPidAlive = false; h.adapter.descendants = 1; }
      };
    }

    await assert.rejects(activateManagedService({ mode: "upgrade", binding: h.candidate }, h.deps), refusal);

    untouched(h);
    assert.equal(h.adapter.preflightCalls.length, preflights);
    assert.deepEqual(h.adapter.snapshot, native);
    assert.deepEqual(fs.readFileSync(receiptFile(h)), receipt);
    assert.equal(fs.existsSync(candidateFile(h)), false);
    assert.equal(fs.existsSync(drainFile(h)), false);
  });
}

test("a fresh definition cannot be written beside an already recorded live daemon", async t => {
  const h = setup(t);
  h.adapter.snapshot = null;

  await assert.rejects(activateManagedService({ mode: "install", binding: h.candidate }, h.deps),
    /live daemon is already recorded/);

  assert.deepEqual(h.adapter.events, []);
  assert.equal(h.adapter.snapshot, null);
  assert.equal(readServiceReceipt(h.paths), null);
  assert.equal(fs.existsSync(candidateFile(h)), false);
});
