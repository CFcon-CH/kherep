import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CodexTransportError } from "../modules/atl-jira-brokers/confluence-codex-http.mts";
import { macosCodexStore, openMacosCodexBrowser, prepareMacosCodexConsent } from "../modules/atl-jira-brokers/confluence-codex-macos.mts";
import { macosCodexPipe } from "../modules/atl-jira-brokers/confluence-codex-macos-pipe.mts";

const peer = `
  const scenario = JSON.parse(process.argv[1]);
  const frame = (status, bytes = Buffer.alloc(0)) => {
    const header = Buffer.alloc(5);
    header[0] = status.charCodeAt(0);
    header.writeUInt32BE(bytes.length, 1);
    process.stdout.write(Buffer.concat([header, bytes]));
  };
  if (scenario.malformed) process.stdout.write(Buffer.from([75, 255, 255, 255, 255]));
  else frame(scenario.ready || "K");
  let value = scenario.value ? Buffer.from(scenario.value) : undefined;
  let pending = Buffer.alloc(0);
  process.stdin.on("data", chunk => {
    pending = Buffer.concat([pending, chunk]);
    if (pending.length < 5 || pending.length < 5 + pending.readUInt32BE(1)) return;
    const op = String.fromCharCode(pending[0]);
    const body = pending.subarray(5);
    pending = Buffer.alloc(0);
    if (op === "L") frame(scenario.load || (value ? "O" : "M"), value);
    else if (op === "S") { value = body; frame(scenario.save || "O"); }
    else if (op === "U" && body.toString().startsWith("https://auth.openai.com/")) frame(scenario.browser || "O");
    else frame("E");
  });
  process.stdin.on("end", () => { process.exitCode = scenario.exit || 0; });
`;
type Scenario = { ready?: string; value?: string; load?: string; save?: string; browser?: string; exit?: number; malformed?: boolean };
const peerArgs = (scenario: Scenario) => ["--input-type=commonjs", "-e", peer, JSON.stringify(scenario)];
const store = (scenario: Scenario = {}) => macosCodexStore({ file: process.execPath, args: peerArgs(scenario) });
const storageError = /Codex authorization: protected macOS storage is unavailable/;

test("the macOS wrapper exchanges bounded grant frames without native account access", async () => {
  const original = { marker: "synthetic state" };
  assert.deepEqual(await store().transaction(async tx => {
    assert.equal(await tx.load(), undefined);
    await tx.save(original);
    return tx.load();
  }), original);
  await assert.rejects(store().transaction(tx => tx.save("x".repeat(96 * 1024))), storageError);
  await assert.rejects(store({ save: "E" }).transaction(tx => tx.save(original)), storageError);
  await assert.rejects(store({ value: "not-json" }).transaction(tx => tx.load()), storageError);
  await assert.rejects(store({ load: "E" }).transaction(tx => tx.load()), storageError);
});

test("the macOS wrapper fails closed when a peer is busy, malformed, unavailable, or fails on close", async () => {
  const never = async () => assert.fail("the transaction was admitted");
  await assert.rejects(store({ ready: "B" }).transaction(never), /protected storage is busy/);
  await assert.rejects(store({ ready: "E" }).transaction(never), storageError);
  await assert.rejects(store({ malformed: true }).transaction(never), storageError);
  await assert.rejects(store({ exit: 7 }).transaction(async () => 42), storageError);
  const controller = new AbortController();
  controller.abort(new Error("synthetic cancellation"));
  await assert.rejects(store().transaction(never, controller.signal), error => error === controller.signal.reason);
});

test("the macOS frame pipe refuses overlapping reads and oversized writes", async () => {
  const failure = () => new CodexTransportError("synthetic frame refused");
  const pipe = macosCodexPipe(process.execPath, peerArgs({}), failure);
  try {
    const ready = pipe.ready();
    await assert.rejects(pipe.ready(), /synthetic frame refused/);
    await assert.rejects(pipe.exchange("S", Buffer.alloc(96 * 1024 + 1)), /synthetic frame refused/);
    assert.deepEqual(await ready, { status: "K", bytes: Buffer.alloc(0) });
  } finally {
    assert.equal(await pipe.close(), true);
  }
});

test("the macOS browser rejects malformed or foreign targets before protected lookup", async () => {
  for (const url of ["bad", "https://example.invalid/api/accounts/authorize", "https://auth.openai.com/other",
    "https://synthetic@auth.openai.com/api/accounts/authorize", "https://:synthetic@auth.openai.com/api/accounts/authorize",
    "https://auth.openai.com/api/accounts/authorize#synthetic",
    "https://auth.openai.com/api/accounts/authorize?id_token_hint=synthetic"]) {
    await assert.rejects(openMacosCodexBrowser(url), /could not open the macOS browser/);
  }
  if (process.platform !== "darwin") await assert.rejects(prepareMacosCodexConsent(), storageError);
});

test("macOS consent installs one private helper and the browser uses it only for validated URLs", {
  skip: process.platform !== "darwin" && "requires macOS home permissions",
}, async t => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "kherep-codex-helper-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const home = await realpath(scratch);
  const privateDir = path.join(home, ".kherep", "semantic-terra-macos");
  const helper = path.join(privateDir, "kherep-terra-keychain-v1");
  t.mock.method(os, "userInfo", (() => ({
    homedir: home, username: "synthetic", uid: process.getuid!(), gid: process.getgid!(), shell: null,
  })) as typeof os.userInfo);
  let compilerStatus = 1;
  let concurrentPublish = false;
  const cc = t.mock.method(childProcess, "spawnSync", ((file: string, args: string[]) => {
    assert.equal(file, "/usr/bin/clang");
    assert.ok(args.at(-1)?.startsWith(privateDir + path.sep));
    if (compilerStatus === 0) {
      writeFileSync(args.at(-1)!, "synthetic helper bytes");
      if (concurrentPublish) writeFileSync(helper, "synthetic concurrent helper", { flag: "wx", mode: 0o700 });
    }
    return { status: compilerStatus };
  }) as typeof childProcess.spawnSync);
  const spawn = childProcess.spawn;
  let scenario: Scenario = {};
  t.mock.method(childProcess, "spawn", ((file: string, args: string[], options: childProcess.SpawnOptions) => {
    assert.equal(file, helper);
    assert.ok(args.length === 1 && (args[0] === "browser-v1" || args[0] === "store-v1"));
    return spawn(process.execPath, peerArgs(scenario), options);
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  await assert.rejects(macosCodexStore().transaction(async () => assert.fail("missing helper admitted")), storageError);
  await assert.rejects(prepareMacosCodexConsent(), /macOS helper build failed/);
  assert.deepEqual(await readdir(privateDir), []);
  compilerStatus = 0;
  await prepareMacosCodexConsent();
  assert.equal((await stat(helper)).mode & 0o7777, 0o700);
  assert.equal(await readFile(helper, "utf8"), "synthetic helper bytes");
  await prepareMacosCodexConsent();
  assert.equal(cc.mock.callCount(), 2, "repeat consent reuses the enrolled helper");

  const url = "https://auth.openai.com/api/accounts/authorize?state=synthetic";
  await openMacosCodexBrowser(url);
  assert.equal(await macosCodexStore().transaction(tx => tx.load()), undefined);
  scenario = { ready: "B" };
  await assert.rejects(openMacosCodexBrowser(url), /could not open the macOS browser/);
  scenario = { browser: "E" };
  await assert.rejects(openMacosCodexBrowser(url), /could not open the macOS browser/);

  await chmod(helper, 0o755);
  await assert.rejects(prepareMacosCodexConsent(), storageError);
  await chmod(helper, 0o700);
  await chmod(privateDir, 0o755);
  await assert.rejects(macosCodexStore().transaction(async () => assert.fail("foreign mode admitted")), storageError);
  await chmod(privateDir, 0o700);
  await rm(helper);
  await assert.rejects(openMacosCodexBrowser(url), storageError);
  concurrentPublish = true;
  await prepareMacosCodexConsent();
  assert.equal(await readFile(helper, "utf8"), "synthetic concurrent helper");
  assert.deepEqual(await readdir(privateDir), [path.basename(helper)]);
  await rm(helper);
  await mkdir(helper);
  await assert.rejects(openMacosCodexBrowser(url), storageError);
});
