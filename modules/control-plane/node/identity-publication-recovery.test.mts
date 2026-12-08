import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { claimIdentityPublisher } from "./identity-publication-writer.mts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { SessionInfo } from "../protocol.mts";
import { nodePaths, type NodePaths, writeConfig } from "./config.mts";
import { recordingSessions } from "./exchange-sessions.mts";
import { readJson } from "./inbox.mts";
import { onboard } from "./onboard.mts";
import { authorityAllows, authorityStatus, createAdmissionAuthority } from "./session-authority.mts";
import { fixtureEvidence, syntheticListing } from "./session-authority-fixture.mts";
import { identitySnapshotOf } from "./session-identity.mts";
import { labelsFile, readBindingView, readLabelState } from "./session-labels.mts";
import { livenessFile, readLivenessSnapshot } from "./session-lifecycle.mts";

const NOW = 1_000_000;
const ID = "00000000-0000-4000-8000-000000000003";
const NODE = "00000000-0000-4000-8000-000000000005";
const member: SessionInfo = { runtime: "claude-code", kind: "interactive", state: "running", name: "planner", sessionId: ID };
const facts = { hostname: "synthetic-node", os: "win32", arch: "x64", cpus: 2, memoryBytes: 1024 };
const output = (paths: NodePaths) => [livenessFile(paths), paths.sessions, labelsFile(paths)];

function fixture(t: test.TestContext, existing = true) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-watermark-recovery-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const paths = nodePaths(directory);
  fs.mkdirSync(paths.dir);
  fs.writeFileSync(paths.policy, JSON.stringify({ version: 1, allowedCommands: [], wake: { enabled: true, sessions: ["planner"] } }));
  if (existing) writeConfig(paths.config, { version: 1, nodeId: NODE, controlUrl: "https://control.example.invalid",
    name: "synthetic", publicKey: "synthetic", privateKeyFile: paths.privateKey, policyFile: paths.policy,
    enrolledAt: new Date(NOW - 60_000).toISOString() });
  return paths;
}

function publication(paths: NodePaths, now: number, watermark?: () => number | null | undefined, log: (line: string) => void = () => {}) {
  const authority = createAdmissionAuthority(paths);
  const list = async () => syntheticListing(authority, [{ ...member, canonicalIdentity: {
    version: 1, source: "claude-list", runtime: "claude-code", sessionId: ID, observedAt: now, lifecycleGeneration: 0,
  } }] satisfies SessionInfo[], [fixtureEvidence(member, "running", now)], now);
  return recordingSessions(paths, list, log, () => now, undefined, undefined, authority, undefined, undefined, watermark);
}

test("managed recovery advances valid generation 5 to Worker 41 + 1 and preserves the existing name binding", async t => {
  const paths = fixture(t);
  for (let step = 1; step <= 5; step++) await publication(paths, NOW - 100 + step)();
  const previous = readLabelState(paths)!;
  assert.equal(readLivenessSnapshot(paths)?.generation, 5);
  assert.equal(previous.bindings[0]?.token, "planner");
  const rows = await publication(paths, NOW, () => 41)();
  assert.deepEqual(identitySnapshotOf(rows), { version: 1, generation: 42 });
  assert.equal(readLivenessSnapshot(paths)?.generation, 42);
  assert.equal(readJson<{ generation: number }>(paths.sessions)?.generation, 42);
  const current = readLabelState(paths)!;
  assert.equal(current.epoch, previous.epoch);
  assert.deepEqual(current.bindings, previous.bindings);
  assert.deepEqual(current.knownTokens, previous.knownTokens);
});

test("managed recovery from total loss publishes a fresh exact actor under a withheld historical alias", async t => {
  const paths = fixture(t), logs: string[] = [];
  const rows = await publication(paths, NOW, () => 41, line => logs.push(line))();
  assert.deepEqual(logs.filter(line => line.includes("identity-recovery-watermark")), ["kherep-node: identity-recovery-watermark-present"]);
  assert.deepEqual(identitySnapshotOf(rows), { version: 1, generation: 42 });
  assert.deepEqual(rows.map(row => [row.sessionId, row.state]), [[ID, "running"]]);
  assert.equal(readBindingView(paths).status, "history-unavailable");
  assert.equal(readJson<{ labelBindingEpoch: string }>(paths.sessions)?.labelBindingEpoch, "history-unavailable");
  assert.equal(fs.existsSync(labelsFile(paths)), false);
});

test("an enrolled headerless-era node with null Worker floor cannot reissue a historical alias after restart", async t => {
  const paths = fixture(t), logs: string[] = [];
  const first = await publication(paths, NOW, () => null, line => logs.push(line))();
  const second = await publication(paths, NOW + 100, () => null, line => logs.push(line))();
  assert.deepEqual(logs.filter(line => line.includes("identity-recovery-watermark")), ["kherep-node: identity-recovery-watermark-empty"]);
  assert.deepEqual(identitySnapshotOf(first), { version: 1, generation: 1 });
  assert.deepEqual(identitySnapshotOf(second), { version: 1, generation: 2 });
  assert.equal(readBindingView(paths).status, "history-unavailable");
  assert.equal(readJson<{ labelBindingEpoch: string }>(paths.sessions)?.labelBindingEpoch, "history-unavailable");
});

test("only a successful new enrollment can prepare an empty context for a fresh null-watermark binding", async t => {
  const paths = fixture(t, false);
  await onboard({ paths, controlUrl: "https://control.example.invalid", code: "synthetic-onetime-code", facts, runtimes: [],
    fetch: async () => Response.json({ nodeId: NODE }, { status: 201 }) });
  assert.equal(readLabelState(paths)?.bindings.length, 0);
  const epoch = readLabelState(paths)?.epoch;
  assert.ok(epoch);
  const rows = await publication(paths, NOW, () => null)();
  assert.deepEqual(identitySnapshotOf(rows), { version: 1, generation: 1 });
  assert.equal(readLabelState(paths)?.epoch, epoch);
  assert.equal(readLabelState(paths)?.bindings[0]?.token, "planner");
});

test("refuses structured corrupt ledger and saturation before mutating any identity file", async t => {
  const paths = fixture(t);
  await assert.rejects(publication(paths, NOW, () => Number.MAX_SAFE_INTEGER), /identity-generation-exhausted/);
  assert.equal(output(paths).some(file => fs.existsSync(file)), false);
  const invalid = '{"version":1,"generation":5,"sessions":[{"runtime":"claude-code","state":"archived"}],"tombstones":[]}\n';
  fs.writeFileSync(livenessFile(paths), invalid);
  await assert.rejects(publication(paths, NOW, () => 41), /identity-local-state-invalid/);
  assert.equal(fs.readFileSync(livenessFile(paths), "utf8"), invalid);
  assert.equal(fs.existsSync(paths.sessions), false);
});

test("confirmed recovery retains original blank bytes before writing a coherent replacement", async t => {
  const paths = fixture(t);
  const fragments = [Buffer.alloc(9), Buffer.from(" \t\r\n"), Buffer.alloc(7)];
  output(paths).forEach((file, index) => fs.writeFileSync(file, fragments[index]));
  const rows = await publication(paths, NOW, () => 41)();
  assert.deepEqual(identitySnapshotOf(rows), { version: 1, generation: 42 });
  const backups = fs.readdirSync(paths.dir).filter(file => file.startsWith(".identity-recovery-"))
    .map(file => fs.readFileSync(path.join(paths.dir, file)).toString("hex"));
  assert.ok(backups.includes(fragments[0].toString("hex")));
  assert.ok(backups.includes(fragments[1].toString("hex")));
  assert.equal(readBindingView(paths).status, "history-unavailable");
  assert.deepEqual(fs.readFileSync(labelsFile(paths)), fragments[2]);
});

test("onboard retains the accepted key if a post-201 local write fails", async t => {
  const paths = fixture(t, false);
  let localKey: Buffer | undefined;
  await assert.rejects(onboard({ paths, controlUrl: "https://control.example.invalid",
    code: "synthetic-onetime-code", facts, runtimes: [], fetch: async () => {
      localKey = fs.readFileSync(paths.privateKey);
      fs.unlinkSync(paths.policy);
      fs.mkdirSync(paths.policy);
      return Response.json({ nodeId: NODE }, { status: 201 });
    },
  }), { code: "EISDIR" });
  assert.ok(localKey);
  assert.deepEqual(fs.readFileSync(paths.privateKey), localKey);
  assert.equal(fs.existsSync(paths.config), false);
});

test("superseded asynchronous discovery cannot overwrite a newer committed projection", async t => {
  const paths = fixture(t);
  const authority = createAdmissionAuthority(paths);
  let release!: (rows: SessionInfo[]) => void;
  const deferred = new Promise<SessionInfo[]>(resolve => { release = resolve; });
  const older = recordingSessions(paths, () => deferred, () => {}, () => NOW, undefined, undefined,
    authority, undefined, undefined, () => 41);
  const stale = older();
  await publication(paths, NOW + 100, () => 41)();
  const before = output(paths).filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file));
  release(syntheticListing(authority, [{ ...member }], [fixtureEvidence(member, "running", NOW)], NOW));
  await assert.rejects(stale, /superseded session listing/);
  assert.deepEqual(output(paths).filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file)), before);
});

test("recovery waits without admission until the same publisher has a fresh complete observation", async t => {
  const paths = fixture(t), authority = createAdmissionAuthority(paths);
  let complete = false;
  const list = recordingSessions(paths, async () => complete
    ? syntheticListing(authority, [{ ...member }], [fixtureEvidence(member, "running", NOW)], NOW)
    : [{ ...member }], () => {}, () => NOW, undefined, undefined, authority, undefined, undefined, () => 41);
  await assert.rejects(list(), /identity-recovery-awaiting-observation/);
  assert.equal(output(paths).some(file => fs.existsSync(file)), false);
  assert.equal(authorityAllows(authority, paths, member, 42, NOW), false);
  complete = true;
  assert.deepEqual(identitySnapshotOf(await list()), { version: 1, generation: 42 });
  assert.equal(authorityStatus(authority), "committed");
  assert.equal(authorityAllows(authority, paths, member, 42, NOW), true);
});

test("reports the measured Windows parent sync limitation only once per publication lane", {
  skip: process.platform !== "win32",
}, async t => {
  const paths = fixture(t), log: string[] = [];
  const fd = fs.openSync(paths.dir, "r");
  let unsupported = false;
  try { fs.fsyncSync(fd); } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "EPERM");
    unsupported = true;
  } finally { fs.closeSync(fd); }
  await publication(paths, NOW, () => 41, line => log.push(line))();
  await publication(paths, NOW + 100, () => 41, line => log.push(line))();
  assert.deepEqual(log.filter(line => line.includes("directory sync unavailable")),
    unsupported ? ["kherep-node: identity file synced; Windows directory sync unavailable"] : []);
});

test("a competing process fences a paused publisher before its old connection closes and releases only its own claim", async t => {
  const paths = fixture(t);
  const old = claimIdentityPublisher(paths);
  old.assertCurrent();
  const authority = createAdmissionAuthority(paths);
  let finish!: (rows: SessionInfo[]) => void;
  const blocked = new Promise<SessionInfo[]>(resolve => { finish = resolve; });
  const pending = recordingSessions(paths, () => blocked, () => {}, () => NOW, undefined, undefined, authority,
    undefined, undefined, () => 41, old)();

  const source = "import { claimIdentityPublisher } from " + JSON.stringify(new URL("./identity-publication-writer.mts", import.meta.url).href)
    + ";import { nodePaths } from " + JSON.stringify(new URL("./config.mts", import.meta.url).href)
    + ";const owner=claimIdentityPublisher(nodePaths(process.argv[1]));"
    + "process.send('claimed');process.on('message', message => { if(message==='verify'){owner.assertCurrent();process.send('current');} "
    + "else if(message==='release'){owner.release();process.disconnect();} });";
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, path.dirname(paths.dir)], {
    stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
  });
  let errorText = "";
  assert.ok(child.stderr);
  child.stderr.on("data", (chunk: Buffer) => { errorText += chunk.toString("utf8"); });
  const exited = once(child, "exit", { signal: AbortSignal.timeout(15_000) });
  void exited.catch(() => {});
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const [claimed] = await once(child, "message", { signal: AbortSignal.timeout(8_000) });
  assert.equal(claimed, "claimed");
  finish(syntheticListing(authority, [{ ...member }], [fixtureEvidence(member, "running", NOW)], NOW));
  await assert.rejects(pending, /identity-publisher-superseded/);
  assert.equal(output(paths).some(file => fs.existsSync(file)), false);
  old.release();
  const confirmation = once(child, "message", { signal: AbortSignal.timeout(5_000) });
  child.send("verify");
  assert.equal((await confirmation)[0], "current");
  child.send("release");
  assert.deepEqual(await exited, [0, null], errorText);
  assert.throws(() => old.assertCurrent(), /identity-publisher-superseded/);
  const successor = claimIdentityPublisher(paths);
  successor.assertCurrent();
  successor.release();
});

test("losing the response after synthetic redemption preserves the key and blocks an overwrite", async t => {
  const paths = fixture(t, false);
  let redeemed = false;
  let original: Buffer | undefined;
  const options = { paths, controlUrl: "https://control.example.invalid", code: "synthetic-onetime-code", facts, runtimes: [],
    fetch: async () => {
      original = fs.readFileSync(paths.privateKey);
      redeemed = true;
      throw new Error("synthetic transport lost the accepted response");
    },
  };
  await assert.rejects(onboard(options), { message: "identity-enrollment-unconfirmed" });
  assert.equal(redeemed, true);
  assert.ok(original);
  assert.deepEqual(fs.readFileSync(paths.privateKey), original);
  assert.equal(fs.existsSync(paths.config), false);
  redeemed = false;
  await assert.rejects(onboard(options), { message: "identity-enrollment-key-present" });
  assert.equal(redeemed, false);
  assert.deepEqual(fs.readFileSync(paths.privateKey), original);
});

test("an unsupported legacy Worker preserves a valid established publication", async t => {
  const paths = fixture(t);
  await publication(paths, NOW - 100)();
  const existing = readLabelState(paths)!;
  const result = await publication(paths, NOW, () => undefined)();
  assert.deepEqual(identitySnapshotOf(result), { version: 1, generation: 2 });
  assert.equal(readLabelState(paths)?.epoch, existing.epoch);
  assert.deepEqual(readLabelState(paths)?.bindings, existing.bindings);
});

for (const damaged of [false, true]) {
  test("an unsupported legacy Worker with " + (damaged ? "corrupt" : "missing") + " identity state cannot publish", async t => {
    const paths = fixture(t), logs: string[] = [];
    const bad = Buffer.alloc(12);
    if (damaged) fs.writeFileSync(livenessFile(paths), bad);
    await assert.rejects(publication(paths, NOW, () => undefined, line => logs.push(line)), /identity-watermark-unavailable/);
    assert.deepEqual(logs, ["kherep-node: identity-watermark-unavailable"]);
    if (damaged) assert.deepEqual(fs.readFileSync(livenessFile(paths)), bad);
    else assert.equal(fs.existsSync(livenessFile(paths)), false);
    assert.equal(fs.existsSync(paths.sessions), false);
    assert.equal(fs.existsSync(labelsFile(paths)), false);
  });
}
