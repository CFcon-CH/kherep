import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { nodePaths } from "./config.mts";
import { acquireServiceLock } from "./service-records.mts";
import { createServiceOwnerProbe } from "./service-owner-probe.mts";
import { reclaimContenderProgram } from "./service-reclaim-outcome-fixture.mts";
import {
  beginServiceDrain, defaultServiceOwnerProbe, describeServiceDrain, serviceAdmissionsIdle, serviceDrainFile,
  ServiceDrainActiveError, waitForServiceAdmission, withServiceAdmission, type ServiceAdmissionBlocker, type ServiceOwnerProbe,
} from "./service-drain.mts";

test("a service drain blocks new admissions and observes an admission that already holds a lease", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-drain-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  let releaseOperation!: () => void;
  let admitted!: () => void;
  const entered = new Promise<void>(resolve => { admitted = resolve; });
  const release = new Promise<void>(resolve => { releaseOperation = resolve; });
  const operation = withServiceAdmission(paths, async () => { admitted(); await release; });
  await entered;
  const endDrain = beginServiceDrain(paths);
  assert.equal(serviceAdmissionsIdle(paths), false);
  await assert.rejects(withServiceAdmission(paths, async () => {}), /draining new session admissions/);
  releaseOperation();
  await operation;
  assert.equal(serviceAdmissionsIdle(paths), true);
  endDrain();
});

test("a drain published during lease creation denies new work and releases the lease", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-drain-admission-"));
  const paths = nodePaths(root);
  const owner = { version: 1 as const, pid: process.pid, startedAt: new Date(0).toISOString(), owner: "synthetic" };
  const drainProbe: ServiceOwnerProbe = { current: () => owner, active: () => true };
  const drain = serviceDrainFile(paths);
  let releaseDrain: () => void = () => {};
  let publishedDrain = "";
  t.after(() => {
    releaseDrain();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const admissionProbe: ServiceOwnerProbe = {
    ...drainProbe,
    current: () => {
      releaseDrain = beginServiceDrain(paths, drainProbe);
      publishedDrain = fs.readFileSync(drain, "utf8");
      return owner;
    },
  };

  let calls = 0;
  await assert.rejects(withServiceAdmission(paths, async () => { calls++; }, admissionProbe), ServiceDrainActiveError);
  assert.equal(calls, 0);
  assert.deepEqual(fs.readdirSync(path.join(paths.dir, "service", "admissions")), []);
  assert.equal(describeServiceDrain(paths, drainProbe), "active");
  assert.equal(fs.readFileSync(drain, "utf8"), publishedDrain);
  releaseDrain();
  assert.equal(describeServiceDrain(paths, drainProbe), "none");
});

test("deferred service work acquires only after the drain is released", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-deferred-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const endDrain = beginServiceDrain(paths);
  let calls = 0;
  const pending = waitForServiceAdmission(paths, async () => { calls += 1; return "done"; }, { intervalMs: 5 });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 0, "the deferred operation cannot run while the drain is active");
  endDrain();
  assert.equal(await pending, "done");
  assert.equal(calls, 1);
  assert.equal(serviceAdmissionsIdle(paths), true);
});

test("a crashed controller drain and transaction lock are recovered only after owner provenance proves them stale", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-stale-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const stale = { version: 1 as const, pid: 41, startedAt: "2026-10-14T10:00:00.000Z", owner: "operator" };
  const current = { version: 1 as const, pid: 42, startedAt: "2026-10-14T11:00:00.000Z", owner: "operator" };
  const probe: ServiceOwnerProbe = { current: () => current, active: (owner) => owner.pid === 42 ? true : false };
  fs.mkdirSync(path.dirname(serviceDrainFile(paths)), { recursive: true });
  fs.writeFileSync(serviceDrainFile(paths), JSON.stringify(stale));
  const endDrain = beginServiceDrain(paths, probe);
  assert.equal(JSON.parse(fs.readFileSync(serviceDrainFile(paths), "utf8")).pid, 42);
  assert.throws(() => beginServiceDrain(paths, probe), /already active/);
  endDrain();

  const lock = path.join(paths.dir, "service", "transaction.lock");
  fs.writeFileSync(lock, JSON.stringify(stale));
  const release = acquireServiceLock(paths, probe);
  assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).pid, 42);
  assert.throws(() => acquireServiceLock(paths, probe), /already active/);
  release();
});

function staleDrainFixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-drain-recheck-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const drain = serviceDrainFile(paths);
  const stale = { version: 1 as const, pid: 41, startedAt: "2026-10-14T10:00:00.000Z", owner: "synthetic" };
  const current = { ...stale, pid: 42, startedAt: "2026-10-14T11:00:00.000Z" };
  fs.mkdirSync(path.dirname(drain), { recursive: true });
  fs.writeFileSync(drain, JSON.stringify(stale), { mode: 0o600 });
  return { paths, drain, stale, current };
}

test("a second claimant releasing the stale drain lets the first acquire", t => {
  const { paths, drain, stale, current } = staleDrainFixture(t);
  const competitor = { ...current, pid: 43 };
  let reclaims = 0;
  const release = beginServiceDrain(paths, {
    current: () => current,
    active(owner) {
      assert.deepEqual(owner, stale);
      reclaims++;
      assert.equal(reclaims, 1);
      const releaseCompetitor = beginServiceDrain(paths, {
        current: () => competitor, active: () => false,
      });
      try {
        assert.deepEqual(JSON.parse(fs.readFileSync(drain, "utf8")), competitor);
      } finally {
        releaseCompetitor();
      }
      assert.equal(fs.existsSync(drain), false);
      return false;
    },
  });
  try {
    assert.equal(reclaims, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(drain, "utf8")), current);
    assert.deepEqual(fs.readdirSync(path.dirname(drain)), [path.basename(drain)]);
  } finally {
    release();
  }
  assert.deepEqual(fs.readdirSync(path.dirname(drain)), []);
});

test("reclaim refuses a non-file drain replacement and preserves it", t => {
  const { paths, drain, stale, current } = staleDrainFixture(t);
  const sentinel = path.join(drain, "fixture-sentinel");
  let probes = 0;
  assert.throws(() => beginServiceDrain(paths, {
    current: () => current,
    active(owner) {
      assert.deepEqual(owner, stale);
      probes++;
      fs.unlinkSync(drain);
      fs.mkdirSync(drain);
      fs.writeFileSync(sentinel, "untouched replacement");
      return false;
    },
  }), { message: "another managed service drain is already active; its owner cannot be verified" });
  assert.equal(probes, 1);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "untouched replacement");
  assert.deepEqual(fs.readdirSync(path.dirname(drain)), [path.basename(drain)]);
});

test("a non-file admission lease cannot be reported idle", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-admission-file-kind-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const current = { version: 1 as const, pid: 42, startedAt: "2026-10-14T11:00:00.000Z", owner: "synthetic" };
  const lease = path.join(paths.dir, "service", "admissions", "synthetic-lease");
  fs.mkdirSync(lease, { recursive: true });
  let activeProbes = 0;
  let blockers = 0;
  const probe: ServiceOwnerProbe = {
    current: () => current, active: () => { activeProbes++; return false; },
  };
  assert.throws(() => serviceAdmissionsIdle(paths, probe, () => { blockers++; }),
    { message: "service admission lease owner cannot be verified" });
  assert.equal(fs.statSync(lease).isDirectory(), true);
  assert.equal(activeProbes, 0);
  assert.equal(blockers, 0);

  fs.rmdirSync(lease);
  assert.equal(serviceAdmissionsIdle(paths, probe), true);
});

test("an unreadable controller owner is UNKNOWN and is never removed as stale", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-unknown-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const owner = { version: 1 as const, pid: 41, startedAt: "2026-10-14T10:00:00.000Z", owner: "operator" };
  const probe: ServiceOwnerProbe = { current: () => owner, active: () => "unknown" };
  fs.mkdirSync(path.dirname(serviceDrainFile(paths)), { recursive: true });
  fs.writeFileSync(serviceDrainFile(paths), JSON.stringify(owner));
  assert.throws(() => beginServiceDrain(paths, probe), /cannot be verified/);
  assert.equal(fs.existsSync(serviceDrainFile(paths)), true);
});

test("crashed admission leases recover only with positive stale-owner provenance", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-admission-stale-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const dir = path.join(paths.dir, "service", "admissions");
  const lease = path.join(dir, "crashed-owner");
  const stale = { version: 1 as const, pid: 41, startedAt: "2026-10-14T10:00:00.000Z", owner: "operator" };
  const current = { version: 1 as const, pid: 42, startedAt: "2026-10-14T11:00:00.000Z", owner: "operator" };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(lease, `${JSON.stringify(stale)}\n`);
  const staleProbe: ServiceOwnerProbe = { current: () => current, active: () => false };
  assert.equal(serviceAdmissionsIdle(paths, staleProbe), true);
  assert.equal(fs.existsSync(lease), false);

  fs.writeFileSync(lease, `${JSON.stringify(stale)}\n`);
  const unknownProbe: ServiceOwnerProbe = { current: () => current, active: () => "unknown" };
  assert.throws(() => serviceAdmissionsIdle(paths, unknownProbe), /cannot be verified/);
  assert.equal(fs.existsSync(lease), true);
});

test("Windows lock ownership uses the OS principal when inherited account variables change", { skip: process.platform !== "win32" }, (t) => {
  const domain = process.env.USERDOMAIN;
  const user = process.env.USERNAME;
  t.after(() => {
    if (domain === undefined) delete process.env.USERDOMAIN; else process.env.USERDOMAIN = domain;
    if (user === undefined) delete process.env.USERNAME; else process.env.USERNAME = user;
  });
  const before = defaultServiceOwnerProbe.current();
  process.env.USERDOMAIN = "SYNTHETIC-DOMAIN";
  process.env.USERNAME = "synthetic-user";
  const after = defaultServiceOwnerProbe.current();
  assert.equal(after.owner, before.owner);
  assert.match(after.owner, /^S-\d+(?:-\d+)+$/);
  assert.notEqual(defaultServiceOwnerProbe.active(after), false, "a live owner is never classified as stale from inherited environment drift");
  assert.equal(defaultServiceOwnerProbe.active({ ...after, owner: "EXAMPLE\\legacy-account" }), "unknown",
    "a legacy account-name owner cannot be classified stale against a SID observation");
});

test("concurrent processes serialize stale-owner reclaim", { timeout: 30_000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-reclaim-"));
  const children: ReturnType<typeof spawn>[] = [];
  t.after(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const file = path.join(temp, "owner.lock");
  const gate = path.join(temp, "go");
  const releaseGate = path.join(temp, "release");
  const outcomes = [path.join(temp, "outcome-1"), path.join(temp, "outcome-2")];
  const moduleUrl = pathToFileURL(path.resolve("modules/control-plane/node/service-drain.mts")).href;
  const stalePid = 2_000_000_000;
  fs.writeFileSync(file, `${JSON.stringify({ ...defaultServiceOwnerProbe.current(), pid: stalePid, startedAt: "2000-01-01T00:00:00.000Z" })}\n`);
  const program = (outcome: string) => reclaimContenderProgram({ outcome, gate, releaseGate, file, moduleUrl, stalePid });
  const run = (outcome: string) => {
    const child = spawn(process.execPath, ["--input-type=module", "--eval", program(outcome)], { stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    const result = new Promise<string>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", code => code === 0 ? resolve(stdout.trim()) : reject(new Error("synthetic contender failed")));
    });
    return result;
  };
  const bounded = async <T,>(operation: Promise<T>, timeoutMs: number): Promise<T> => {
    let timer!: NodeJS.Timeout;
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("synthetic contenders timed out")), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  };
  const contenders = outcomes.map(run);
  fs.writeFileSync(gate, "go");
  await bounded((async () => {
    while (!outcomes.every(outcome => fs.existsSync(outcome))) await new Promise(resolve => setTimeout(resolve, 10));
  })(), 10_000);
  const observed = outcomes.map(outcome => fs.readFileSync(outcome, "utf8")).sort();
  assert.deepEqual(observed, ["blocked", "owned"], observed.join(" | "));
  fs.writeFileSync(releaseGate, "release");
  const results = (await bounded(Promise.all(contenders), 15_000)).sort();
  assert.equal(results.filter(value => value === "owned").length, 1, results.join(" | "));
  assert.equal(results.filter(value => value.startsWith("blocked:")).length, 1, results.join(" | "));
});

test("Windows creation-time proof reclaims admissions, drain and lock despite unreadable SID", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-partial-owner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const stale = { version: 1 as const, pid: 4242, startedAt: "2026-10-14T10:00:00.000Z", owner: "S-1-5-21-1-2-3-1001" };
  const current = { ...stale, pid: 4343 };
  let startedAt = "2026-10-14T18:30:00.000Z";
  let observations = 0;
  const native = createServiceOwnerProbe({ platform: "win32", spawn: (_command, _args, options) => {
    assert.equal(options.env?.KHEREP_OWNER_PID, "4242");
    observations += 1;
    return { pid: 0, output: [], status: 0, signal: null, stderr: "",
      stdout: JSON.stringify({ status: "found", startedAt, owner: null }) };
  } });
  const probe: ServiceOwnerProbe = { current: () => current, active: native.active };
  const dir = path.join(paths.dir, "service", "admissions");
  const lease = path.join(dir, "synthetic-lease");
  fs.mkdirSync(dir, { recursive: true });
  const bytes = `${JSON.stringify(stale)}\n`;
  fs.writeFileSync(lease, bytes, { mode: 0o600 });
  assert.equal(serviceAdmissionsIdle(paths, probe), true);
  assert.equal(fs.existsSync(lease), false);
  for (const file of [serviceDrainFile(paths), path.join(paths.dir, "service", "transaction.lock")]) {
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    const before = observations;
    const release = file === serviceDrainFile(paths) ? beginServiceDrain(paths, probe) : acquireServiceLock(paths, probe);
    assert.equal(observations - before, 2, "shared reclaim rechecks the stale generation under its reclaim lock");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, current.pid);
    release();
    assert.equal(fs.existsSync(file), false);
  }
  startedAt = stale.startedAt;
  fs.writeFileSync(lease, bytes, { mode: 0o600 });
  assert.throws(() => serviceAdmissionsIdle(paths, probe), { message: "service admission lease owner cannot be verified" });
  assert.equal(fs.readFileSync(lease, "utf8"), bytes);
});

test("admission stale-owner recovery retains bytes changed during the probe", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-admission-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const dir = path.join(paths.dir, "service", "admissions");
  const lease = path.join(dir, "synthetic-lease");
  const owner = { version: 1 as const, pid: 4242, startedAt: "2026-10-14T10:00:00.000Z", owner: "synthetic" };
  const replacement = `${JSON.stringify({ ...owner, pid: 4444 })}\n`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(lease, JSON.stringify(owner), { mode: 0o600 });
  const probe: ServiceOwnerProbe = { current: () => ({ ...owner, pid: 4343 }), active: () => {
    fs.writeFileSync(lease, replacement);
    return false;
  } };
  assert.throws(() => serviceAdmissionsIdle(paths, probe), /owner changed during verification/);
  assert.equal(fs.readFileSync(lease, "utf8"), replacement);
});

test("both active-owner paths report only a safe admission descriptor", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-admission-descriptor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const dir = path.join(paths.dir, "service", "admissions");
  const name = "RAW-FILENAME-CANARY with spaces";
  const owner = { version: 1 as const, pid: 4242, startedAt: "2026-10-14T12:00:00+02:00", owner: "RAW-OWNER-CANARY" };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(owner), { mode: 0o600 });
  for (const exactCurrent of [true, false]) {
    const blocked: ServiceAdmissionBlocker[] = [];
    const probe: ServiceOwnerProbe = { current: () => ({ ...owner, pid: exactCurrent ? owner.pid : 4343 }), active: () => {
      assert.equal(exactCurrent, false, "the current owner bypasses the active probe"); return true;
    } };
    assert.equal(serviceAdmissionsIdle(paths, probe, blocker => blocked.push(blocker)), false);
    assert.deepEqual(blocked, [{ leaseId: crypto.createHash("sha256").update(name).digest("hex").slice(0, 12),
      pid: 4242, startedAt: "2026-10-14T10:00:00.000Z" }]);
    assert.doesNotMatch(JSON.stringify(blocked), /RAW-|with spaces|control-plane|admissions/);
  }
});

test("describeServiceDrain distinguishes none, active and stale", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-describe-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const owner = { version: 1 as const, pid: 41, startedAt: "2026-10-14T10:00:00.000Z", owner: "operator" };
  let active: boolean | "unknown" = true;
  const probe: ServiceOwnerProbe = { current: () => owner, active: () => active };
  assert.equal(describeServiceDrain(paths, probe), "none");
  fs.mkdirSync(path.dirname(serviceDrainFile(paths)), { recursive: true });
  fs.writeFileSync(serviceDrainFile(paths), JSON.stringify(owner), { mode: 0o600 });
  assert.equal(describeServiceDrain(paths, probe), "active");
  active = false;
  assert.equal(describeServiceDrain(paths, probe), "stale");
  assert.equal(fs.existsSync(serviceDrainFile(paths)), true, "describing a stale drain never removes it");
  active = "unknown";
  assert.equal(describeServiceDrain(paths, probe), "unknown");
  fs.writeFileSync(serviceDrainFile(paths), "not json", { mode: 0o600 });
  assert.equal(describeServiceDrain(paths, probe), "unknown");
});

test("an aborted admission wait preserves the drain and never starts the operation", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-abort-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const owner = { version: 1 as const, pid: 41, startedAt: "2026-10-14T10:00:00.000Z", owner: "synthetic" };
  const probe: ServiceOwnerProbe = { current: () => owner, active: () => true };
  const release = beginServiceDrain(paths, probe);
  const drain = serviceDrainFile(paths);
  const before = fs.readFileSync(drain, "utf8");
  const operation = async () => assert.fail("the operation cannot start under the drain");
  try {
    const immediate = new AbortController();
    const beforeEntry = new Error("synthetic pre-abort");
    immediate.abort(beforeEntry);
    await assert.rejects(waitForServiceAdmission(paths, operation, { probe, signal: immediate.signal }), error => error === beforeEntry);

    const waiting = new AbortController();
    const duringWait = new Error("synthetic abort during wait");
    const register = waiting.signal.addEventListener.bind(waiting.signal);
    const listener = t.mock.method(waiting.signal, "addEventListener", (...args: Parameters<typeof register>) => {
      register(...args);
      waiting.abort(duringWait);
    });
    await assert.rejects(waitForServiceAdmission(paths, operation, { probe, signal: waiting.signal, intervalMs: 10_000 }),
      error => error === duringWait);
    assert.equal(listener.mock.callCount(), 1);
    assert.equal(fs.readFileSync(drain, "utf8"), before);
    assert.equal(fs.existsSync(path.join(paths.dir, "service", "admissions")), false);
  } finally { release(); }
  assert.equal(fs.existsSync(drain), false);
});
