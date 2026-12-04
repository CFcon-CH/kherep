import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { readServiceBackup, readServiceReceipt, saveServiceBackup, serviceRoot, writeServiceReceipt } from "./service-records.mts";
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
