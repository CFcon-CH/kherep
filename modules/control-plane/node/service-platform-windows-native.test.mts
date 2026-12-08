import assert from "node:assert/strict";
import childProcess, { type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { legacyDaemonArguments, managedArguments, quoteWindowsArg, windowsManagedAction } from "./service-definitions.mts";
import {
  WINDOWS_READ_SCRIPT, WINDOWS_WRITE_SCRIPT, WindowsServiceAdapter, windowsFreshXml, windowsPrincipalSid,
  windowsTaskProvenanceValid,
} from "./service-platform-windows.mts";
import { WINDOWS_PROCESS_PROVENANCE_SCRIPT, WINDOWS_STOP_SCRIPT } from "./service-platform-windows-process.mts";
import { resolveServiceRunnerBinding } from "./service-runner-binding.mts";
import { supervisorArguments } from "./service-supervisor-data.mts";
import { setup } from "./service-transaction-fixture.mts";
import {
  FAILED_WRITE_SNAPSHOT, type FailedServiceWrite, type NativeServiceSnapshot, type ServiceAction, type ServiceBinding,
  type WindowsServiceSummary,
} from "./service-types.mts";

// Issue #1077. The adapter's own PowerShell calls run against a synthetic responder in place of spawnSync:
// no Scheduled Task and no PowerShell process is touched on any host.

const owner = "S-1-5-21-1-2-3-1001";
const startedAt = "2026-10-14T10:00:00.000Z";

type Call = "task-read" | "task-write" | "current-user" | "environment-read" | "process-executable"
  | "process-provenance" | "task-stop-check" | "principal-sid";
interface Recorded { call: Call; payload: Record<string, unknown> }

function callOf(input: string): Call {
  if (input.endsWith(WINDOWS_READ_SCRIPT)) return "task-read";
  if (input.endsWith(WINDOWS_WRITE_SCRIPT)) return "task-write";
  if (input.endsWith(WINDOWS_PROCESS_PROVENANCE_SCRIPT)) return "process-provenance";
  if (input.endsWith(WINDOWS_STOP_SCRIPT)) return "task-stop-check";
  if (input.includes("WindowsIdentity]::GetCurrent()")) return "current-user";
  if (input.includes("$payload.identity")) return "principal-sid";
  if (input.includes("GetEnvironmentVariable")) return "environment-read";
  if (input.includes("Win32_Process -Filter")) return "process-executable";
  return assert.fail("unexpected native script");
}

// Each call takes the next answer queued for its name; an unqueued call fails the test.
function nativeResponder(t: TestContext, answers: Partial<Record<Call, string[]>>): Recorded[] {
  const calls: Recorded[] = [];
  const mock = t.mock.method(childProcess, "spawnSync", ((executable: string, _args: string[],
    options: SpawnSyncOptionsWithStringEncoding) => {
    assert.equal(executable, "powershell.exe");
    const call = callOf(String(options.input));
    const payload = JSON.parse(Buffer.from(String(options.env?.KHEREP_SERVICE_PAYLOAD), "base64").toString("utf8"));
    calls.push({ call, payload });
    const stdout = answers[call]?.shift();
    if (stdout === undefined) assert.fail(`no synthetic answer for ${call}`);
    return { pid: 0, output: [null, stdout, ""], stdout, stderr: "", status: 0, signal: null };
  }) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return calls;
}

function summary(action: ServiceAction): WindowsServiceSummary {
  return { owner, logonType: "InteractiveToken", runLevel: "LeastPrivilege", enabled: true, logonTriggers: 1,
    triggerTypes: ["LogonTrigger"], logonTriggerEnabled: true, logonTriggerUser: owner, actionTypes: ["Exec"],
    actions: [action], executionEnvironment: {}, securityDescriptor: "retained" };
}

function snapshot(action: ServiceAction): NativeServiceSnapshot & { windows: WindowsServiceSummary } {
  return { definition: Buffer.from("synthetic XML"), security: Buffer.from("synthetic descriptor"), running: false,
    windows: summary(action) };
}

const selector = (binding: ServiceBinding) => ({ serviceName: binding.serviceName, taskPath: binding.taskPath });
const json = (value: unknown) => JSON.stringify(value);

function managedAdapter(binding: ServiceBinding, stopInvoke?: ConstructorParameters<typeof WindowsServiceAdapter>[0]) {
  const adapter = new WindowsServiceAdapter(stopInvoke);
  const prior = snapshot(windowsManagedAction(binding));
  adapter.read = async () => prior;
  adapter.currentUser = async () => owner;
  return { adapter, prior };
}

test("a Scheduled Task readback maps a missing task, an incomplete answer and every running state", async t => {
  const { old } = setup(t);
  const full = { missing: false, definition: Buffer.from("definition").toString("base64"),
    security: Buffer.from("security").toString("base64"), summary: summary(windowsManagedAction(old)) };
  const calls = nativeResponder(t, { "task-read": [
    json({ missing: true }), json({ missing: false, definition: full.definition }),
    json({ ...full, running: true }), json({ ...full, running: false }), json({ ...full, running: "unknown" }),
  ] });
  const adapter = new WindowsServiceAdapter();

  assert.equal(await adapter.read(old), null);
  await assert.rejects(adapter.read(old), /^Error: Scheduled Task readback is incomplete$/);
  for (const running of [true, false, "unknown"]) {
    const read = await adapter.read(old);
    assert.deepEqual(read, { definition: Buffer.from("definition"), security: Buffer.from("security"), running,
      windows: full.summary });
  }
  assert.deepEqual(calls.map(entry => entry.payload), Array(5).fill(selector(old)));
});

test("a fresh definition refuses execution-affecting Node variables and otherwise names the current user", async t => {
  const { old } = setup(t);
  const calls = nativeResponder(t, {
    "environment-read": [json({ NODE_OPTIONS: "--synthetic" }), "{}", "{}"],
    "current-user": [owner, "not a SID"],
  });

  const adapter = new WindowsServiceAdapter();
  await assert.rejects(adapter.fresh(old), /^Error: host has execution-affecting Node environment variables$/);
  assert.deepEqual(await adapter.fresh(old), windowsFreshXml(old, owner));
  // The resolved identity is kept: the second readback does not ask again.
  assert.equal(await adapter.currentUser(), owner);
  assert.equal(calls.filter(entry => entry.call === "current-user").length, 1);

  await assert.rejects(new WindowsServiceAdapter().fresh(old), /^Error: Scheduled Task current-user identity is unresolved$/);
  assert.deepEqual(await new WindowsServiceAdapter().freshSecurity(old), Buffer.alloc(0));
});

test("a managed adoption reads the Node executable from the running process", async t => {
  const { old } = setup(t);
  const node = "C:\\Program Files\\Node\\node.exe";
  const calls = nativeResponder(t, { "process-executable": [
    json({ missing: false, executable: node }), json({ missing: true }), json({ missing: false, executable: "node.exe" }),
  ] });
  const adapter = new WindowsServiceAdapter();
  const prior = snapshot(windowsManagedAction(old));

  assert.equal(await adapter.adoptionNode(prior, 41), node);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(adapter.adoptionNode(prior, 41), /^Error: Scheduled Task Node executable is unavailable$/);
  }
  await assert.rejects(adapter.adoptionNode(prior), /^Error: Scheduled Task Node executable is unavailable$/);
  assert.deepEqual(calls.map(entry => entry.payload), Array(3).fill({ pid: 41 }));
});

test("a task write accepts a confirmed readback and carries the stored task when the security differs", async t => {
  const { old } = setup(t);
  const stored = Buffer.from("stored definition").toString("base64"), actual = Buffer.from("actual security").toString("base64");
  const calls = nativeResponder(t, { "task-write": [
    json({ ok: true }), json({ ok: false, definition: stored, security: actual, running: false }),
    "{}", json({ ok: false, definition: stored, security: actual, running: "yes" }),
    json({ ok: false, definition: "=", security: actual, running: true }),
  ] });
  const adapter = new WindowsServiceAdapter();
  const definition = Buffer.from("requested definition"), security = Buffer.from("requested security");

  await adapter.write(old, definition, security);
  assert.deepEqual(calls[0].payload, { ...selector(old), definition: definition.toString("base64"),
    security: security.toString("base64") });

  const differs = await adapter.write(old, definition, security).then(() => assert.fail("write accepted a different security"),
    (error: FailedServiceWrite) => error);
  assert.equal(differs.message, "Scheduled Task security readback differs");
  assert.deepEqual(differs[FAILED_WRITE_SNAPSHOT], { definition: Buffer.from("stored definition"),
    security: Buffer.from("actual security"), running: false });
  assert.equal(Object.keys(differs).length, 0);

  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(adapter.write(old, definition, security), /^Error: Scheduled Task write readback is incomplete$/);
  }
});

function provenance(binding: ServiceBinding, descendants: number) {
  return json({ missing: false, executable: binding.nodeExecutable,
    commandLine: [binding.nodeExecutable, ...managedArguments(binding)].map(quoteWindowsArg).join(" "),
    created: startedAt, supervisorCreated: startedAt, ownerSid: owner, currentSid: owner, selectedInstances: 1,
    enginePid: 7, engineInAncestry: true, matchingEngineTasks: 1, supervisorPid: 40, supervisorOwner: true,
    daemonDirectChild: true, supervisorChildren: 1, daemonDescendants: descendants });
}

test("Windows startup attests the installed custom root while its proof child is present", async t => {
  const { old } = setup(t);
  const binding = { ...old, configRoot: String.raw`D:\Configured service\scope é`, workspace: String.raw`D:\Work Folder` };
  const installed = snapshot(windowsManagedAction(binding));
  const definition = installed.definition.toString("base64");
  const security = installed.security.toString("base64");
  const persisted = { missing: false, definition, security, summary: installed.windows, running: true };
  const native = nativeResponder(t, { "task-read": [json(persisted), json(persisted)],
    "current-user": [owner], "process-provenance": [provenance(binding, 1)] });
  const adapter = new WindowsServiceAdapter();
  const selection = selector(old);
  const claim = { ...selection, configDir: binding.configRoot.toUpperCase(), workspace: binding.workspace };
  const env = process.env.KHEREP_CONFIG_DIR;
  process.env.KHEREP_CONFIG_DIR = String.raw`E:\Unrelated invocation`;
  t.after(() => { if (env === undefined) delete process.env.KHEREP_CONFIG_DIR; else process.env.KHEREP_CONFIG_DIR = env; });
  const verified = await resolveServiceRunnerBinding(claim, chosen => {
    assert.deepEqual(chosen, selection);
    return adapter.readOwnedRunner(chosen, { pid: 41, startedAt, nodeExecutable: old.nodeExecutable, source: old.source });
  });
  assert.deepEqual(verified, binding);
  assert.deepEqual(native.map(item => item.call), ["task-read", "current-user", "process-provenance", "task-read"]);
  assert.deepEqual(native[2].payload.runnerSnapshot, { definition, security });
});

test("Windows startup rejects ambiguous ownership, unsupported actions and changed native definitions", async t => {
  const { old } = setup(t);
  const selection = selector(old);
  const current = { pid: 41, startedAt, nodeExecutable: old.nodeExecutable, source: old.source };
  const installed = snapshot(windowsManagedAction(old));
  const definition = installed.definition.toString("base64");
  const security = installed.security.toString("base64");
  const persisted = { missing: false, definition, security, summary: installed.windows, running: true };
  const process = (changes: object) => json({ ...JSON.parse(provenance(old, 1)), ...changes });
  nativeResponder(t, { "task-read": [
    json(persisted),
    json(persisted), json(persisted), json(persisted), json(persisted), json(persisted),
    json({ ...persisted, security: Buffer.from("new descriptor").toString("base64") }),
    json({ ...persisted, summary: { ...persisted.summary, actions: [{ executable: "powershell.exe", arguments: "-File unsupported.ps1" }] } }),
  ], "current-user": [owner], "process-provenance": [
    process({ supervisorOwner: false }), process({ daemonDirectChild: false }), process({ daemonDescendants: undefined }),
    process({ commandLine: [old.nodeExecutable, ...managedArguments({ ...old, configRoot: path.join(old.configRoot, "decoy") })]
      .map(quoteWindowsArg).join(" ") }),
    process({ supervisorCreated: "2026-10-14T10:00:01Z" }), process({}),
  ] });
  const adapter = new WindowsServiceAdapter();
  for (let attempt = 0; attempt < 7; attempt++) assert.equal(await adapter.readOwnedRunner(selection, current), null);
});

test("Windows startup refuses absent and mismatched readbacks before process provenance", async t => {
  const { old } = setup(t);
  const installed = snapshot(windowsManagedAction(old));
  const persisted = { missing: false, definition: installed.definition.toString("base64"),
    security: installed.security.toString("base64"), summary: installed.windows, running: true };
  const differentExecutable = path.join(old.configRoot, "different-node.exe");
  fs.writeFileSync(differentExecutable, "synthetic file, never executed");
  const native = nativeResponder(t, {
    "task-read": [
      json({ missing: true }), json({ ...persisted, running: false }),
      json({ ...persisted, summary: { ...persisted.summary, actions: [] } }), json(persisted), json(persisted),
    ],
    "current-user": [owner],
  });
  const runtime = { pid: 41, startedAt, nodeExecutable: old.nodeExecutable, source: old.source };
  const adapter = new WindowsServiceAdapter();
  for (const candidate of [runtime, runtime, runtime,
    { ...runtime, source: { ...old.source, root: path.join(old.configRoot, "different-pin") } },
    { ...runtime, nodeExecutable: differentExecutable },
  ]) {
    assert.equal(await adapter.readOwnedRunner(selector(old), candidate), null);
  }
  assert.deepEqual(native.map(call => call.call), ["task-read", "task-read", "task-read", "task-read", "task-read", "current-user"]);
});

test("process ownership needs the managed daemon and waits until its descendants are gone", async t => {
  const { old } = setup(t);
  const calls = nativeResponder(t, { "process-provenance": [
    json({ missing: true }), provenance(old, 0), provenance(old, 1), provenance(old, 0),
    provenance(old, 1), json({ missing: true }),
  ] });
  const { adapter, prior } = managedAdapter(old);

  assert.equal(await adapter.processOwned(41, old, startedAt), false);
  assert.equal(await adapter.processOwned(41, old, startedAt), true);
  assert.equal(await adapter.processOwned(41, old, startedAt), true);
  await assert.rejects(adapter.processOwned(41, old, startedAt), /^Error: Windows process ownership changed while waiting$/);
  assert.equal(calls.length, 6);
  assert.deepEqual(calls[0].payload, { pid: 41, ...selector(old), action: prior.windows.actions[0],
    wrapper: { executable: old.nodeExecutable, argv: [old.nodeExecutable, ...supervisorArguments(old)], kind: "managed" } });
});

function stopCheck(daemonPid: number) {
  return json({ owned: true, busy: false, daemonPid, daemonCreated: startedAt, supervisorPid: 40, supervisorCreated: startedAt });
}

test("a preflight with daemon context checks the managed or the legacy family without issuing a stop", async t => {
  const { old, candidate } = setup(t);
  const calls = nativeResponder(t, { "task-stop-check": [stopCheck(41), stopCheck(41)] });
  const expected = { pid: 41, startedAt };

  const managed = managedAdapter(old, () => assert.fail("a check-only preflight issued the stop script"));
  await managed.adapter.preflightStop(old, expected);
  assert.deepEqual(calls[0].payload.daemon, { executable: old.nodeExecutable, argv: [old.nodeExecutable, ...managedArguments(old)] });
  assert.equal(calls[0].payload.checkOnly, true);
  assert.deepEqual(calls[0].payload.expected, expected);

  const wrapper = path.join(old.source.root, "legacy wrapper.ps1");
  fs.writeFileSync(wrapper, "# synthetic legacy wrapper\n");
  const legacy = new WindowsServiceAdapter(() => assert.fail("a check-only preflight issued the stop script"));
  legacy.read = async () => snapshot({ executable: "powershell.exe", arguments: `-File ${quoteWindowsArg(wrapper)}` });
  legacy.currentUser = async () => owner;
  await legacy.preflightStop(candidate, { ...expected, sourceRoot: old.source.root });
  assert.deepEqual(calls[1].payload.daemon, { executable: candidate.nodeExecutable,
    argv: [candidate.nodeExecutable, ...legacyDaemonArguments(candidate, old.source.root)] });
  assert.equal(calls.length, 2);
});

test("a principal resolves only to a translated SID and a task provenance is valid only when clear", t => {
  const calls = nativeResponder(t, { "principal-sid": [
    json({ ok: true, sid: owner }), json({ ok: false }), json({ ok: true, sid: "not a SID" }), json({ ok: true }),
  ] });
  assert.equal(windowsPrincipalSid("SYNTHETIC\\operator"), owner);
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.throws(() => windowsPrincipalSid("SYNTHETIC\\operator"), /^Error: Scheduled Task principal identity is unresolved$/);
  }
  assert.deepEqual(calls.map(entry => entry.payload), Array(4).fill({ identity: "SYNTHETIC\\operator" }));

  const clear = { ownerSid: owner, currentSid: owner, selectedInstances: 1, enginePid: 7, engineInAncestry: true,
    matchingEngineTasks: 1, supervisorPid: 40, supervisorOwner: true, daemonDirectChild: true, supervisorChildren: 1,
    daemonDescendants: 0 };
  assert.equal(windowsTaskProvenanceValid(clear), true);
  assert.equal(windowsTaskProvenanceValid({ ...clear, daemonDescendants: 1 }), false);
  assert.equal(windowsTaskProvenanceValid({ ...clear, currentSid: "S-1-5-21-9" }), false);
});

test("a stop that fails with a non-Error value keeps the family unproven", async t => {
  const { old } = setup(t);
  const { adapter } = managedAdapter(old, () => { throw "synthetic failure"; });
  await assert.rejects(adapter.stop(old, { pid: 41, startedAt }), {
    message: "Windows stop proof is unavailable", code: "STOP_NATIVE_REFUSED", familyUnproven: true, notIssued: false,
  });
});
