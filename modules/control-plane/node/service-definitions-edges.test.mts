import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  adoptMacDefinition, retargetMacDefinition, validateWindowsAdoption, validateWindowsManaged, windowsArgs,
  windowsLegacyLogFile, windowsManagedAction, windowsSupervisorProcess,
} from "./service-definitions.mts";
import type { ServiceBinding, WindowsServiceSummary } from "./service-types.mts";

const binding = (root: string): ServiceBinding => ({
  serviceName: "KherepNode", platform: "win32", taskPath: "\\", workspace: path.join(root, "work space"),
  configRoot: path.join(root, "config"), nodeExecutable: path.join(root, "Node Runtime", "node.exe"),
  source: { root: path.join(root, "source pin"), commit: "a".repeat(40), digest: "b".repeat(64), kind: "pin", verified: true },
  logFile: path.join(root, "service logs", "daemon.log"), supervisorGeneration: "22222222-2222-4222-8222-222222222222",
});

const summaryOf = (actions: WindowsServiceSummary["actions"]): WindowsServiceSummary => ({
  owner: "S-1-5-21-1-2-3-1001", logonType: "InteractiveToken", runLevel: "LeastPrivilege", enabled: true,
  logonTriggers: 1, triggerTypes: ["LogonTrigger"], logonTriggerEnabled: true, logonTriggerUser: null,
  actionTypes: ["Exec"], actions, executionEnvironment: null as unknown as Record<string, string>, securityDescriptor: "synthetic",
});

// A fixed SystemRoot, restored afterwards, so the managed action is the same on every host.
function systemRoot(t: test.TestContext, value: string | undefined): void {
  const previous = process.env.SystemRoot;
  if (value === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = value;
  t.after(() => { if (previous === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = previous; });
}

test("macOS adoption and retarget refuse a foreign label, and retarget refuses execution-affecting environment", () => {
  const b = { ...binding(path.resolve("synthetic")), platform: "darwin" as const };
  const legacy = { Label: "org.example.other", ProgramArguments: [b.nodeExecutable, "cli.mts", "daemon"] };
  assert.throws(() => adoptMacDefinition(legacy, b, 1000), /label does not match/);
  assert.throws(() => retargetMacDefinition(legacy, b), /label does not match/);
  assert.throws(() => retargetMacDefinition({ ...legacy, Label: b.serviceName, EnvironmentVariables: { node_path: "/foreign" } }, b),
    /execution-affecting environment/);
  assert.throws(() => adoptMacDefinition({ ...legacy, Label: b.serviceName, ProgramArguments: "node cli.mts daemon" }, b, 1000),
    /unsupported program arguments/);
});

test("the managed Windows action needs an absolute system root and uses the configured one", t => {
  const b = binding(path.resolve("synthetic"));
  systemRoot(t, "relative\\Windows");
  assert.throws(() => windowsManagedAction(b), /system root is unavailable/);
  process.env.SystemRoot = "E:\\WinRoot";
  assert.equal(windowsManagedAction(b).executable, "E:\\WinRoot\\System32\\conhost.exe");
});

test("Windows argument parsing keeps escaped quotes and backslashes and rejects an open quote", () => {
  assert.deepEqual(windowsArgs(String.raw`a\"b "c d" e\\"f g" h\\`), ['a"b', "c d", "e\\f g", "h\\\\"]);
  assert.deepEqual(windowsArgs("  spaced   out  "), ["spaced", "out"]);
  assert.throws(() => windowsArgs('"unterminated'), /malformed quoted arguments/);
});

test("the legacy log path is read only from a conhost action with an absolute -LogFile", () => {
  assert.throws(() => windowsLegacyLogFile({ executable: "powershell.exe", arguments: "-LogFile C:\\log.txt" }), /log path is unavailable/);
  assert.throws(() => windowsLegacyLogFile({ executable: "conhost.exe", arguments: "--headless pwsh.exe" }), /log path is unavailable/);
  assert.throws(() => windowsLegacyLogFile({ executable: "conhost.exe", arguments: "--headless pwsh.exe -LogFile" }), /log path is unavailable/);
  assert.throws(() => windowsLegacyLogFile({ executable: "conhost.exe", arguments: "--headless pwsh.exe -LogFile logs\\daemon.log" }),
    /log path is unavailable/);
  assert.equal(windowsLegacyLogFile({ executable: "C:\\Windows\\System32\\CONHOST", arguments: "-logfile C:\\logs\\daemon.log" }),
    "C:\\logs\\daemon.log");
});

test("the supervisor process is managed only for the exact managed action, legacy for PowerShell, and refused otherwise", t => {
  systemRoot(t, "C:\\Windows");
  const b = binding(path.resolve("synthetic"));
  const managed = windowsManagedAction(b);
  assert.equal(windowsSupervisorProcess(managed, b).kind, "managed");
  assert.equal(windowsSupervisorProcess({ ...managed, executable: "D:\\Other\\conhost.exe" }, b).kind, "legacy");
  assert.equal(windowsSupervisorProcess({ ...managed, arguments: `${managed.arguments} extra` }, b).kind, "legacy");
  assert.equal(windowsSupervisorProcess(managed, { ...b, logFile: undefined }).kind, "legacy");
  assert.deepEqual(windowsSupervisorProcess({ executable: "C:\\Tools\\pwsh.exe", arguments: "-File run.ps1" }, b),
    { executable: "C:\\Tools\\pwsh.exe", argv: ["C:\\Tools\\pwsh.exe", "-File", "run.ps1"], kind: "legacy" });
  assert.throws(() => windowsSupervisorProcess({ executable: "conhost.exe", arguments: "--headless" }, b), /unsupported supervisor action/);
  assert.throws(() => windowsSupervisorProcess({ executable: "cmd.exe", arguments: "/c node" }, b), /unsupported supervisor action/);
});

test("Windows adoption refuses a foreign owner, a non-interactive logon and every malformed dedicated supervisor", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-definition-edges-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const b = binding(root);
  const external = path.join(root, "supervisor.ps1");
  fs.writeFileSync(external, "& $NodeExe $Cli daemon\n");
  const log = path.join(root, "daemon.log");
  const conhost = (args: string) => summaryOf([{ executable: "C:\\Windows\\System32\\conhost.exe", arguments: args }]);
  const valid = `--headless pwsh.exe -NoProfile -NonInteractive -File "${external}" -Workspace "${b.source.root}" -NodeExe "${b.nodeExecutable}" -LogFile "${log}"`;
  const owner = summaryOf([]).owner;
  assert.doesNotThrow(() => validateWindowsAdoption(conhost(valid), b, owner));
  assert.throws(() => validateWindowsAdoption(conhost(valid), b, "S-1-5-21-9-9-9-9999"), /belongs to another user/);
  assert.throws(() => validateWindowsAdoption({ ...conhost(valid), logonType: "Password" }, b, owner), /interactive current-user task/);
  assert.throws(() => validateWindowsAdoption({ ...conhost(valid), logonType: null as unknown as string }, b, owner),
    /interactive current-user task/);
  assert.throws(() => validateWindowsAdoption({ ...conhost(valid), triggerTypes: ["BootTrigger"] }, b, owner), /exactly one logon trigger/);
  assert.throws(() => validateWindowsAdoption({ ...conhost(valid), logonTriggerUser: 1001 as unknown as string }, b, owner), /another user/);
  assert.throws(() => validateWindowsAdoption({ ...conhost(valid), actionTypes: ["ComHandler"] }, b, owner), /exactly one Exec action/);
  const malformed = [
    valid.replace("--headless ", ""),
    valid.replace("pwsh.exe", "cmd.exe"),
    valid.replace("-NoProfile", "-NoLogo"),
    valid.replace("-NonInteractive", "-Interactive"),
    valid.replace("-File", "-Command"),
    valid.replace("-Workspace", "-Root"),
    valid.replace("-NodeExe", "-Node"),
    valid.replace("-LogFile", "-Log"),
  ];
  for (const args of malformed) {
    assert.throws(() => validateWindowsAdoption(conhost(args), b, owner), /unsupported dedicated supervisor action/, args);
  }
  assert.throws(() => validateWindowsAdoption(conhost(valid.replace(b.nodeExecutable, path.join(root, "other-node.exe"))), b, owner),
    /Node executable does not match/);
  assert.throws(() => validateWindowsAdoption(conhost(valid.replace(`"${log}"`, "logs\\daemon.log")), b, owner), /log path is not absolute/);
  assert.throws(() => validateWindowsAdoption(conhost(valid.replace(`"${external}"`, "supervisor.ps1")), b, owner),
    /unsupported PowerShell wrapper/);
  assert.throws(() => validateWindowsAdoption(summaryOf([{ executable: "cmd.exe", arguments: "/c node" }]), b, owner),
    /unsupported PowerShell wrapper/);
});

test("a direct PowerShell wrapper must live inside the verified source", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-definition-wrapper-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const b = binding(root);
  fs.mkdirSync(b.source.root, { recursive: true });
  const outside = path.join(root, "outside.ps1");
  fs.writeFileSync(outside, "& $node $cli daemon\n");
  const summary = summaryOf([{ executable: "powershell.exe", arguments: `-NoProfile -File "${outside}"` }]);
  assert.throws(() => validateWindowsAdoption(summary, b, summary.owner), /outside the verified source/);
  const trailing = summaryOf([{ executable: "powershell.exe", arguments: `-File "${outside}" -Extra` }]);
  assert.throws(() => validateWindowsAdoption(trailing, b, summary.owner), /unsupported PowerShell wrapper/);
});

test("Windows managed validation refuses any action that differs from the managed one", t => {
  systemRoot(t, "C:\\Windows");
  const b = binding(path.resolve("synthetic"));
  const action = windowsManagedAction(b);
  const owner = summaryOf([]).owner;
  assert.doesNotThrow(() => validateWindowsManaged(summaryOf([{ ...action, executable: "c:\\windows\\system32\\CONHOST.EXE" }]), b, owner));
  for (const changed of [{ ...action, executable: "D:\\Windows\\System32\\conhost.exe" }, { ...action, arguments: `${action.arguments} x` },
    { ...action, workingDirectory: undefined }, { ...action, workingDirectory: path.resolve("elsewhere") }]) {
    assert.throws(() => validateWindowsManaged(summaryOf([changed]), b, owner), /does not match the managed source/);
  }
});
