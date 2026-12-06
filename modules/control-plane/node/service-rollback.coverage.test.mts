import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { candidateFile, caught, drainFile, failedUpgrade, receiptFile, secondCall, world } from "./service-candidate-fixture.mts";
import { claimServiceLaunchPermit, issueServiceLaunchPermit } from "./service-launch-permit.mts";
import {
  readServiceBackup, readServiceCandidate, readServiceReceipt, saveServiceBackup, serviceRoot, writeServiceReceipt,
} from "./service-records.mts";
import { rollbackManagedService } from "./service-rollback.mts";
import { seedManaged, setup } from "./service-transaction-fixture.mts";

for (const status of ["absent", "unknown"] as const) {
  test(`rollback refuses a native snapshot that is ${status} and releases the transaction lock`, async t => {
    const h = setup(t);
    seedManaged(h);
    const previous = {
      definition: Buffer.from("SYNTHETIC_PRIOR_DEFINITION"),
      security: Buffer.from("SYNTHETIC_PRIOR_SECURITY"),
      running: false as const,
    };
    const backup = saveServiceBackup(h.paths, previous, {
      receipt: null, priorSource: h.candidate.source, now: "2026-10-14T09:00:00.000Z",
    });
    const receipt = { ...readServiceReceipt(h.paths)!, previousBackup: backup.id };
    writeServiceReceipt(h.paths, receipt);

    h.adapter.snapshot = status === "absent" ? null : { ...h.adapter.snapshot!, running: "unknown" };
    const service = serviceRoot(h.paths);
    const lock = path.join(service, "transaction.lock");
    const receiptFile = path.join(service, "receipt.json");
    const before = fs.readFileSync(receiptFile);
    const readNative = h.adapter.read.bind(h.adapter);
    const probe = t.mock.method(h.adapter, "read", async () => {
      assert.equal(fs.existsSync(lock), true);
      return readNative();
    });
    await assert.rejects(rollbackManagedService({ binding: h.old }, h.deps),
      { message: "current managed service state cannot be verified" });

    assert.equal(probe.mock.callCount(), 1);
    assert.deepEqual(h.adapter.events, []);
    assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(fs.readFileSync(receiptFile), before);
    assert.deepEqual(fs.readdirSync(path.join(service, "backups")), [backup.id]);
    assert.deepEqual(readServiceBackup(h.paths, backup.id), { backup, snapshot: previous });
  });
}

const permitFile = (h: ReturnType<typeof setup>) => path.join(serviceRoot(h.paths), "launch-permit.json");

test("rollback refuses an unverified prior source without disturbing the current candidate or its permit", async t => {
  const { h } = await failedUpgrade(t);
  const pending = readServiceCandidate(h.paths);
  assert.ok(pending);
  issueServiceLaunchPermit(h.paths, pending.binding);
  const permit = fs.readFileSync(permitFile(h));
  const before = world(h);

  await assert.rejects(rollbackManagedService({ binding: h.old }, { ...h.deps, verifySource: () => false }),
    /previous source cannot be verified/);

  assert.equal(world(h), before);
  assert.deepEqual(fs.readFileSync(permitFile(h)), permit);
  assert.equal(claimServiceLaunchPermit(h.paths, pending.binding), true);
  assert.equal(fs.existsSync(path.join(serviceRoot(h.paths), "transaction.lock")), false);
});

test("rollback stops the active candidate but preserves recovery evidence if its prepared record cannot be saved", async t => {
  const { h } = await failedUpgrade(t);
  const pending = readServiceCandidate(h.paths);
  assert.ok(pending);
  const candidate = fs.readFileSync(candidateFile(h));
  const receipt = fs.readFileSync(receiptFile(h));
  issueServiceLaunchPermit(h.paths, pending.binding);
  const permit = fs.readFileSync(permitFile(h));
  const deps = secondCall(h);
  const firstEvent = h.adapter.events.length;

  const error = await caught(rollbackManagedService({ binding: h.old }, { ...deps,
    writeCandidate: () => { throw new Error("synthetic rollback record persistence failure"); },
  }));

  assert.equal(error.code, "SERVICE_ROLLBACK_FAILED");
  assert.equal(error.stage, "write");
  assert.equal(error.blocker, "RECOVERY_RECORD_PERSISTENCE_FAILED");
  assert.equal(h.adapter.snapshot?.definition.toString(), "RAW_NEW_XML");
  assert.equal(h.adapter.snapshot?.running, false);
  assert.deepEqual(h.adapter.events.slice(firstEvent).filter(event => /^(stop|start:|write:)/.test(event)), ["stop"]);
  assert.deepEqual(fs.readFileSync(candidateFile(h)), candidate);
  assert.deepEqual(fs.readFileSync(receiptFile(h)), receipt);
  assert.deepEqual(fs.readFileSync(permitFile(h)), permit);
  assert.equal(fs.existsSync(drainFile(h)), true);
  assert.equal(fs.existsSync(path.join(serviceRoot(h.paths), "transaction.lock")), false);
});

test("rollback recovers the pending candidate when the prior launch fails before claiming its permit", async t => {
  const { h } = await failedUpgrade(t);
  const candidate = fs.readFileSync(candidateFile(h));
  const receipt = fs.readFileSync(receiptFile(h));
  const deps = secondCall(h);
  const start = h.adapter.start.bind(h.adapter);
  let issuedForPrior = false;
  h.adapter.start = async binding => {
    if (binding.source.commit === h.old.source.commit) {
      const permit = JSON.parse(fs.readFileSync(permitFile(h), "utf8")) as { generation: string };
      assert.equal(permit.generation, binding.supervisorGeneration);
      issuedForPrior = true;
      throw new Error("synthetic prior start failed before claiming its permit");
    }
    await start(binding);
  };

  const error = await caught(rollbackManagedService({ binding: h.old }, deps));

  assert.equal(issuedForPrior, true);
  assert.equal(error.stage, "start");
  assert.equal(error.recovery, "restored");
  assert.equal(h.adapter.snapshot?.definition.toString(), "RAW_NEW_XML");
  assert.equal(h.adapter.snapshot?.running, true);
  assert.equal(h.adapter.state?.source?.commit, h.candidate.source.commit);
  assert.deepEqual(fs.readFileSync(candidateFile(h)), candidate);
  assert.deepEqual(fs.readFileSync(receiptFile(h)), receipt);
  assert.equal(fs.existsSync(permitFile(h)), false);
  assert.equal(fs.existsSync(drainFile(h)), false);
});

for (const keepReceipt of [false, true]) {
  test(`rollback of a stopped service ${keepReceipt ? "recovers on a stale receipt readback" : "does not launch the stopped backup"}`, async t => {
    const h = setup(t);
    seedManaged(h);
    h.adapter.snapshot!.running = false;
    h.adapter.oldPidAlive = false;
    h.adapter.state = null;
    const previous = { definition: Buffer.from("STOPPED_PRIOR_XML"), security: Buffer.from("STOPPED_PRIOR_SDDL"), running: false as const };
    const backup = saveServiceBackup(h.paths, previous, {
      receipt: null, priorSource: h.candidate.source, now: "2026-10-14T09:00:00.000Z",
    });
    const currentReceipt = { ...readServiceReceipt(h.paths)!, previousBackup: backup.id };
    writeServiceReceipt(h.paths, currentReceipt);
    const target = receiptFile(h);
    const receipt = fs.readFileSync(target);
    if (keepReceipt) {
      const remove = fs.rmSync;
      t.mock.method(fs, "rmSync", (file: fs.PathLike, options?: fs.RmOptions) => {
        if (String(file) !== target) remove(file, options);
      });
      const error = await caught(rollbackManagedService({ binding: h.old }, h.deps));
      assert.equal(error.stage, "receipt");
      assert.equal(error.recovery, "restored");
      assert.match(error.message, /rollback receipt persistence could not be verified/);
      assert.deepEqual(fs.readFileSync(target), receipt);
      assert.equal(h.adapter.snapshot?.definition.toString(), "MANAGED_OLD_XML");
    } else {
      const result = await rollbackManagedService({ binding: h.old }, h.deps);
      assert.equal(result.backupId, backup.id);
      assert.equal(readServiceReceipt(h.paths), null);
      assert.deepEqual(h.adapter.snapshot, previous);
    }
    assert.equal(h.adapter.snapshot?.running, false);
    assert.equal(h.adapter.events.some(event => event === "stop" || event.startsWith("start:")), false);
    assert.equal(fs.existsSync(candidateFile(h)), false);
    assert.equal(fs.existsSync(permitFile(h)), false);
    assert.equal(fs.existsSync(drainFile(h)), false);
  });
}
