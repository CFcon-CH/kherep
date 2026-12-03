import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  attestMacLaunchAgent, macFileSecurity, parseLaunchctlPrint, readMacPlist, runMacCommand, sameMacLaunchAgent,
  type MacCommand, type MacCommandResult, type MacLaunchAgentProbe,
} from "./service-platform-mac-native.mts";

const target = "gui/1000/org.kherep.synthetic";
const environment = ["inherited environment", "default environment", "environment"]
  .flatMap(name => [`\t${name} = {`, "\t\tSYNTHETIC_ENV_KEY0 => synthetic-value", "\t}"]);
const head = [`${target} = {`, "\tpath = /synthetic/agent.plist", "\ttype = LaunchAgent", "\tstate = waiting", "\tprogram = /synthetic/node"];
const args = ["\targuments = {", "\t\t/synthetic/node", "\t\tdaemon", "\t}"];
const print = (lines: string[]): string => `${[...lines, "}"].join("\n")}\n`;
const result = (status: number | null, stdout = "", stderr = ""): MacCommandResult => ({ status, stdout, stderr });
const one = (value: MacCommandResult): MacCommand => () => value;
const unavailable = /launchd loaded service identity is unavailable/;

test("the native command runner returns output and status, and a start failure as its error", () => {
  const ran = runMacCommand(process.execPath, ["-e", "process.stdout.write('out');process.stderr.write('err');process.exit(3)"]);
  assert.deepEqual(ran, { status: 3, stdout: "out", stderr: "err" });
  const missing = runMacCommand(path.join(os.tmpdir(), "kherep-missing-native-command"), [], 5_000, {});
  assert.equal(missing.status, null);
  assert.ok(missing.error);
});

test("a definition's security needs a regular file, a readable ACL inventory and no extended ACL", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-mac-native-edges-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "agent.plist");
  fs.writeFileSync(file, "<plist/>");
  assert.throws(() => macFileSecurity(root, one(result(0, "-rw-r--r-- 1 u g 0 agent.plist\n"))), /not a regular file/);
  assert.throws(() => macFileSecurity(file, one(result(1))), /ACL inventory is unavailable/);
  assert.throws(() => macFileSecurity(file, one(result(0, ""))), /ACL inventory is empty/);
  assert.throws(() => macFileSecurity(file, one(result(0, "-rw-r--r--+ 1 u g 0 agent.plist\n 0: group:everyone deny delete\n"))),
    /extended ACL/);
  const stat = fs.lstatSync(file);
  assert.deepEqual(JSON.parse(macFileSecurity(file, one(result(0, "-rw-r--r-- 1 u g 0 agent.plist\n"))).toString()),
    { mode: stat.mode & 0o777, uid: stat.uid, gid: stat.gid, acl: "absent" });
});

test("a property list is read only from clean plutil JSON objects", () => {
  for (const value of [result(1, "{}"), result(0, "{}", "warning"), result(0, "[]"), result(0, "null"), result(0, "3")]) {
    assert.throws(() => readMacPlist(one(value), "/synthetic/agent.plist"), /unsupported values/, JSON.stringify(value));
  }
  assert.deepEqual(readMacPlist(one(result(0, "{\"Label\":\"x\"}")), "/synthetic/agent.plist"), { Label: "x" });
});

test("the launchctl parser refuses a foreign header, a non-LaunchAgent and relative or duplicate fields", () => {
  assert.equal(parseLaunchctlPrint(print([...head, ...args, ...environment]), target).kind, "loaded");
  const refused: string[][] = [
    [`gui/1000/other = {`, ...head.slice(1), ...args, ...environment],
    [...head.map(line => line.replace("LaunchAgent", "LaunchDaemon")), ...args, ...environment],
    [...head.map(line => line.replace("program = /synthetic/node", "program = node")), ...args, ...environment],
    [...head.map(line => line.replace("path = /synthetic/agent.plist", "path = agent.plist")), ...args, ...environment],
    [...head, "\tstate = running", ...args, ...environment],
    [...head, ...environment],
    [...head, ...args, ...args, ...environment],
    [...head, "\targuments = {", "\t\tdaemon", ...environment.map(line => line === "\t}" ? "\t\t}" : line)],
    [...head, "\targuments = {", "\t}", ...environment],
    [...head, "\targuments = {", "\tdaemon", "\t}", ...environment],
    [...head, "\targuments = {", "\t\t", "\t}", ...environment],
    [...head, ...args, ...environment.slice(3)],
    [...head, ...args, ...environment.slice(0, -1)],
    [...head, ...args, ...environment, "\tworking directory = relative"],
    [...head, ...args, ...environment, "\tstdout path = /a.log", "\tstdout path = /b.log"],
    [...head, ...args, ...environment, "\tpid = 1", "\tpid = 2"],
    [...head, ...args, ...environment, "\tpid = 012"],
    [...head, ...args, ...environment, "\tpid = 99999999999999999999"],
  ];
  for (const lines of refused) assert.throws(() => parseLaunchctlPrint(print(lines), target), unavailable, lines.join("|"));
  assert.throws(() => parseLaunchctlPrint(print([...head, ...args, ...environment]).slice(0, -1), target), unavailable);
});

test("loaded agents compare by kind, identity and arguments", () => {
  const base: MacLaunchAgentProbe = { kind: "loaded", origin: "/a.plist", program: "/node", arguments: ["/node", "daemon"], pid: 7 };
  assert.equal(sameMacLaunchAgent({ kind: "absent" }, { kind: "absent" }), true);
  assert.equal(sameMacLaunchAgent({ kind: "absent" }, base), false);
  assert.equal(sameMacLaunchAgent(base, { ...base, arguments: ["/node", "daemon"] }), true);
  assert.equal(sameMacLaunchAgent(base, { ...base, arguments: ["/node"] }), false);
  assert.equal(sameMacLaunchAgent(base, { ...base, arguments: ["/node", "other"] }), false);
  assert.equal(sameMacLaunchAgent(base, { ...base, pid: 8 }), false);
});

test("attestation binds the loaded agent to the selected regular definition, pid and configured program", t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-mac-attest-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "agent.plist");
  fs.writeFileSync(file, "<plist/>");
  const probe: MacLaunchAgentProbe = { kind: "loaded", origin: file, program: "/node", arguments: ["/node", "daemon"], pid: 7 };
  assert.doesNotThrow(() => attestMacLaunchAgent({ kind: "absent" }, file));
  assert.throws(() => attestMacLaunchAgent({ ...probe, origin: path.join(root, "absent.plist") }, path.join(root, "absent.plist")),
    /loaded definition is unavailable/);
  fs.mkdirSync(path.join(root, "folder.plist"));
  assert.throws(() => attestMacLaunchAgent({ ...probe, origin: path.join(root, "folder.plist") }, path.join(root, "folder.plist")),
    /loaded definition is unavailable/);
  assert.throws(() => attestMacLaunchAgent(probe, file, undefined, 8), /pid does not match/);
  assert.doesNotThrow(() => attestMacLaunchAgent(probe, file, undefined, 7));
  assert.doesNotThrow(() => attestMacLaunchAgent(probe, file, { Program: "/node", ProgramArguments: ["/node", "daemon"] }));
  for (const configured of [{ Program: "/other", ProgramArguments: ["/node", "daemon"] }, { ProgramArguments: "/node daemon" },
    { Program: "/node" }, { ProgramArguments: [1, "daemon"] }, { ProgramArguments: [] }]) {
    assert.throws(() => attestMacLaunchAgent(probe, file, configured), /does not match selected definition/, JSON.stringify(configured));
  }
  const configured = { ProgramArguments: ["/node", "daemon"], WorkingDirectory: "/work" };
  assert.doesNotThrow(() => attestMacLaunchAgent({ ...probe, workingDirectory: "/work" }, file, configured));
  for (const value of [5, "relative", "/work\0x", "/elsewhere"]) {
    assert.throws(() => attestMacLaunchAgent({ ...probe, workingDirectory: "/work" }, file, { ...configured, WorkingDirectory: value }),
      /does not match selected definition/, String(value));
  }
});
