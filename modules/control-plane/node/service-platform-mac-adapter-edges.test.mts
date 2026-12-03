import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { managedArguments } from "./service-definitions.mts";
import { MacServiceAdapter } from "./service-platform-mac.mts";
import type { MacCommand, MacCommandResult } from "./service-platform-mac-native.mts";
import type { NativeServiceSnapshot, ServiceBinding } from "./service-types.mts";

// The Mac adapter through its injected command runner, on every host.

const label = "org.kherep.synthetic.edges";
const uid = 1234, gid = 5678;
const result = (status: number, stdout = "", stderr = ""): MacCommandResult => ({ status, stdout, stderr });
type Hook = (file: string, args: string[]) => MacCommandResult | undefined;

function fixture(t: test.TestContext, hook: Hook = () => undefined) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-mac-edges-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const file = path.join(home, "Library", "LaunchAgents", `${label}.plist`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sourceRoot = path.join(root, "source");
  const binding: ServiceBinding = { serviceName: label, platform: "darwin", workspace: root, configRoot: path.join(root, "config"),
    nodeExecutable: path.join(root, "node"), source: { root: sourceRoot, commit: "a".repeat(40), digest: "b".repeat(64), kind: "pin", verified: true } };
  const mac = { Label: label, ProgramArguments: [binding.nodeExecutable, ...managedArguments(binding)] };
  const calls: string[] = [];
  const run: MacCommand = (command, args) => {
    calls.push([command, ...args].join(" "));
    const hooked = hook(command, args);
    if (hooked) return hooked;
    if (command === "launchctl" && args[0] === "getenv") return result(1);
    if (command === "launchctl" && args[0] === "print" && args[1] === `gui/${uid}/${label}`) {
      return result(113, "", `Bad request.\nCould not find service "${label}" in domain for user gui: ${uid}\n`);
    }
    if (command === "launchctl" && args[0] === "print" && args[1] === `gui/${uid}`) return result(0, `gui/${uid} = {\n}\n`);
    if (command === "plutil" && args[1] === "xml1") return result(0, "<plist>synthetic</plist>");
    if (command === "plutil") return result(0, JSON.stringify(mac));
    if (command === "/bin/ls") return result(0, "-rw------- 1 operator staff 1 Oct 14 10:00 service.plist\n");
    return result(1, "", "unexpected synthetic command");
  };
  const adapter = new MacServiceAdapter(path.join(root, "service"), home, uid, gid, run);
  return { root, file, binding, mac, adapter, calls };
}

async function withoutNodeEnvironment<T>(body: () => Promise<T>, extra: NodeJS.ProcessEnv = {}): Promise<T> {
  const saved = { NODE_OPTIONS: process.env.NODE_OPTIONS, NODE_PATH: process.env.NODE_PATH };
  delete process.env.NODE_OPTIONS; delete process.env.NODE_PATH;
  Object.assign(process.env, extra);
  try { return await body(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

const snapshot = (mac: NativeServiceSnapshot["mac"], security: object = { mode: 0o600, uid, gid, acl: "absent" }): NativeServiceSnapshot =>
  ({ definition: Buffer.from("synthetic"), security: Buffer.from(JSON.stringify(security)), running: false, mac });

test("a fresh definition is converted by plutil after the launchd environment is verified", async t => {
  const f = fixture(t);
  const plist = await withoutNodeEnvironment(() => f.adapter.fresh(f.binding));
  assert.equal(plist.toString("utf8"), "<plist>synthetic</plist>");
  assert.deepEqual(f.calls.filter(call => call.startsWith("launchctl getenv")), ["launchctl getenv NODE_OPTIONS", "launchctl getenv NODE_PATH"]);
  assert.deepEqual(fs.readdirSync(path.join(f.root, "service", "scratch")), [], "the conversion input is removed");
});

test("execution-affecting Node environment in the host or launchd refuses a definition", async t => {
  await withoutNodeEnvironment(async () => {
    const host = fixture(t);
    await assert.rejects(host.adapter.fresh(host.binding), /host has execution-affecting/);
  }, { NODE_OPTIONS: "--synthetic" });
  const set = fixture(t, (command, args) => command === "launchctl" && args[1] === "NODE_PATH" ? result(0, "/synthetic\n") : undefined);
  await withoutNodeEnvironment(() => assert.rejects(set.adapter.fresh(set.binding), /launchd has execution-affecting/));
  const blank = fixture(t, (command, args) => command === "launchctl" && args[0] === "getenv" ? result(0, "  \n") : undefined);
  await withoutNodeEnvironment(async () => { await blank.adapter.fresh(blank.binding); });
  const broken = fixture(t, (command) => command === "launchctl" ? result(2) : undefined);
  await withoutNodeEnvironment(() => assert.rejects(broken.adapter.fresh(broken.binding), /could not be verified/));
  const plutil = fixture(t, (command) => command === "plutil" ? result(1) : undefined);
  await withoutNodeEnvironment(() => assert.rejects(plutil.adapter.fresh(plutil.binding), /plutil failed for the selected user service/));
});

test("adoption requires a parsed list and owner-only metadata of this user", async t => {
  const f = fixture(t);
  const legacy = { Label: label, ProgramArguments: [f.binding.nodeExecutable,
    path.join(f.binding.source.root, "modules", "control-plane", "node", "cli.mts"), "daemon"] };
  await withoutNodeEnvironment(async () => {
    await assert.rejects(f.adapter.adopted(snapshot(undefined), f.binding, f.binding.source.root), /property list was not parsed/);
    for (const security of [{ mode: 0o600, uid: uid + 1, gid }, { mode: 0o600, uid, gid: gid + 1 }, { mode: 0o620, uid, gid }]) {
      await assert.rejects(f.adapter.adopted(snapshot(legacy, security), f.binding, f.binding.source.root), /foreign ownership/);
    }
    const adopted = await f.adapter.adopted(snapshot(legacy), f.binding, f.binding.source.root);
    assert.equal(adopted.toString("utf8"), "<plist>synthetic</plist>");
    await assert.rejects(f.adapter.retargeted(snapshot(undefined), f.binding), /property list was not parsed/);
    assert.equal((await f.adapter.retargeted(snapshot(f.mac), f.binding)).toString("utf8"), "<plist>synthetic</plist>");
  });
});

test("a managed definition with Node environment variables is refused", async t => {
  const f = fixture(t);
  await withoutNodeEnvironment(async () => {
    await f.adapter.validateManaged(snapshot(f.mac), f.binding);
    await f.adapter.validateManaged(snapshot({ ...f.mac, EnvironmentVariables: { LANG: "C" } }), f.binding);
    await assert.rejects(f.adapter.validateManaged(snapshot({ ...f.mac, EnvironmentVariables: { node_path: "/x" } }), f.binding),
      /execution-affecting environment/);
    await assert.rejects(f.adapter.validateManaged(snapshot(undefined), f.binding), /does not match the managed source/);
  });
});

test("readback refuses task paths and non-regular definitions and reports an unloaded agent as stopped", async t => {
  const f = fixture(t);
  await assert.rejects(f.adapter.read({ ...f.binding, taskPath: "\\Kherep\\" }), /only to Windows Scheduled Tasks/);
  assert.equal(await f.adapter.read(f.binding), null, "no definition and no loaded agent");
  fs.mkdirSync(f.file);
  await assert.rejects(f.adapter.read(f.binding), /not a regular file/);
  fs.rmdirSync(f.file);
  fs.writeFileSync(f.file, "PLIST", { mode: 0o600 });
  const read = await f.adapter.read(f.binding);
  assert.equal(read?.running, false);
  assert.equal(read?.pid, undefined);
  assert.equal(read?.definition.toString("utf8"), "PLIST");
});

test("readback refuses a definition or security that changes while it is read", async t => {
  let prints = 0, lists = 0;
  let file = "";
  const removed = fixture(t, (command, args) => {
    if (command === "launchctl" && args[0] === "print" && args[1].endsWith(label) && ++prints === 2) fs.rmSync(file);
    return undefined;
  });
  file = removed.file;
  fs.writeFileSync(file, "PLIST", { mode: 0o600 });
  await assert.rejects(removed.adapter.read(removed.binding), /configured definition changed/);
  const rewritten = fixture(t, (command) => { if (command === "/bin/ls" && ++lists === 1) fs.writeFileSync(rewritten.file, "OTHER"); return undefined; });
  fs.writeFileSync(rewritten.file, "PLIST", { mode: 0o600 });
  await assert.rejects(rewritten.adapter.read(rewritten.binding), /configured definition changed/);
  let secured = 0;
  const chmodded = fixture(t, (command) => { if (command === "/bin/ls" && ++secured === 1) fs.chmodSync(chmodded.file, 0o400); return undefined; });
  fs.writeFileSync(chmodded.file, "PLIST", { mode: 0o600 });
  await assert.rejects(chmodded.adapter.read(chmodded.binding), /configured security changed/);
});
