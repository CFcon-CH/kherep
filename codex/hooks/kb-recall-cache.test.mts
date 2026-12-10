import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";

import { removePrivateWindowsFixture, verifyLostWindowsFixtureReply, windowsCacheFixtureArea } from "./kb-recall-cache-directory.fixture.mts";
import { verifyWindowsCacheFrame } from "./kb-recall-cache-frame.fixture.mts";
import { rankingCache } from "./kb-recall-cache.mts";
import { recall } from "./kb-recall.mts";

const HINT = { binding: "e".repeat(64), ids: ["37"], truncated: true, createdAt: 2_000_000 };
const SCOPE = ["synthetic workspace", "SYNTH", "model", "synthetic installation", "synthetic query"];

const windowsCacheArea = windowsCacheFixtureArea();

function fixture(t: TestContext, prefix = "kherep-cache-test-") {
  const protectedArea = windowsCacheArea();
  const area = protectedArea ?? path.resolve(import.meta.dirname, "../../.kherep");
  if (!protectedArea) fs.mkdirSync(area, { recursive: true, mode: 0o700 });
  const home = fs.mkdtempSync(path.join(area, prefix));
  t.after(() => protectedArea ? removePrivateWindowsFixture(area, home) :
    fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".cache", "kherep-recall-rankings");
  return { home, dir, store: rankingCache(home, SCOPE) };
}

test("rank slots are isolated by backend, query and installation and expire against the original completion time", async t => {
  const { home, dir, store } = fixture(t);
  await store.write(HINT, HINT.createdAt);
  assert.deepEqual(store.read(HINT.createdAt + 599_000), HINT);
  assert.equal(store.read(HINT.createdAt + 600_000), undefined);
  assert.equal(store.read(HINT.createdAt - 1), undefined);
  for (const [i, revision] of [[2, "local"], [3, "alternate installation"], [4, "different query"]] as const) {
    const scope = [...SCOPE];
    scope[i] = revision;
    assert.equal(rankingCache(home, scope).read(HINT.createdAt), undefined);
  }
  const [name] = fs.readdirSync(dir);
  const bytes = fs.readFileSync(path.join(dir, name), "utf8");
  assert.doesNotMatch(bytes, /synthetic/);
  fs.writeFileSync(path.join(dir, name), bytes.replace('{"key":', '{"key":"duplicate","key":'));
  assert.equal(store.read(HINT.createdAt), undefined);
});

test("unsafe native permissions cannot produce a hit or overwrite the old slot", async t => {
  const { dir, store } = fixture(t);
  await store.write(HINT, HINT.createdAt);
  assert.deepEqual(store.read(HINT.createdAt), HINT);
  const [name] = fs.readdirSync(dir);
  const file = path.join(dir, name);
  const bytes = fs.readFileSync(file);
  if (process.platform === "win32") {
    const acl = spawnSync("C:\\Windows\\System32\\icacls.exe", [file, "/grant", "*S-1-1-0:(R)"],
      { windowsHide: true, stdio: "ignore" });
    assert.equal(acl.status, 0, "set the DACL on the synthetic cache file");
  } else {
    fs.chmodSync(dir, 0o775);
  }
  assert.equal(store.read(HINT.createdAt), undefined);
  await store.write({ ...HINT, ids: ["38"] }, HINT.createdAt);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("the native store never follows a junction or symlink to another directory", async t => {
  const { home, store } = fixture(t);
  const destination = path.join(home, "synthetic-target");
  fs.mkdirSync(destination);
  fs.symlinkSync(destination, path.join(home, ".cache"), process.platform === "win32" ? "junction" : "dir");
  await store.write(HINT, HINT.createdAt);
  assert.equal(store.read(HINT.createdAt), undefined);
  assert.deepEqual(fs.readdirSync(destination), []);
});

test("concurrent native writes publish one complete record", async t => {
  const { home, dir, store } = fixture(t);
  await store.write(HINT, HINT.createdAt);
  assert.deepEqual(store.read(HINT.createdAt), HINT);
  const source = pathToFileURL(path.join(import.meta.dirname, "kb-recall-cache.mts")).href;
  const write = (id: string) => new Promise<void>((resolve, reject) => {
    const hint = { ...HINT, ids: [id] };
    const child = spawn(process.execPath, ["--input-type=module", "--eval",
      `import { rankingCache } from ${JSON.stringify(source)}; await rankingCache(${JSON.stringify(home)}, ${JSON.stringify(SCOPE)}).write(${JSON.stringify(hint)}, ${HINT.createdAt});`],
    { stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error("synthetic writer failed")));
  });
  await Promise.all([write("38"), write("39")]);
  const result = store.read(HINT.createdAt);
  assert.ok(result && ["38", "39"].includes(result.ids[0]));
  assert.deepEqual(fs.readdirSync(dir).map(name => /\.json$/.test(name)), [true]);
});

test("a stalled Windows optional ACL write cannot hold a validated cold-cache hit", {
  skip: process.platform !== "win32",
}, async t => {
  const { home, dir } = fixture(t);
  const cwd = path.join(home, "workspace");
  const prompt = "How does the synthetic dispatch queue verify owner delivery?";
  fs.mkdirSync(path.join(cwd, "tools"), { recursive: true });
  fs.mkdirSync(path.join(home, "kherep"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "tools", "atl-confluence.mts"), "throw new Error('use the fixture broker')");
  fs.writeFileSync(path.join(home, "kherep", "confluence.json"), '{"spaceKey":"KB","spaceId":"90"}');
  const env = { CODEX_HOME: home, KHEREP_WORKSPACE: cwd, KHEREP_SEMANTIC_BACKEND: "model",
    KHEREP_RECALL_CACHE_BINDING: "0".repeat(64), KHEREP_CREDENTIALS_ROOT: path.join(home, "vault") };
  let elapsed = 0;
  let syncAclCalls = 0;
  let closed: Promise<unknown[]> | undefined;
  let child: ReturnType<typeof childProcess.spawn> | undefined;
  const create = childProcess.spawn;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(childProcess, "spawnSync", () => {
    syncAclCalls++;
    elapsed += 5819;
    return { status: null, error: Object.assign(new Error("synthetic timeout"), { code: "ETIMEDOUT" }) };
  });
  t.mock.method(childProcess, "spawn", (_file: string, _args: string[], options: childProcess.SpawnOptions) => {
    child = create(process.execPath, ["--eval", 'setTimeout(() => process.stdout.write("ok"), 30_000)'], options);
    closed = once(child, "close");
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    child?.kill("SIGKILL");
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const outcome = await recall({ cwd, prompt }, {
    env,
    trace: () => {},
    async run() {
      elapsed = 12500;
      return { exit: 0, stderr: "semantic-trace\tbackend=model:codex\tstatus=hit\n", stdout: JSON.stringify({
        status: "hit", count: 1, truncated: false,
        hits: [{ id: "43", title: "Synthetic queue", evidence: "evidence-confirmed", url: "https://wiki.example.test/wiki/spaces/KB/pages/43" }],
        cache: { binding: "d".repeat(64), reused: false },
      }) };
    },
  });
  assert.equal(outcome?.status, "hit");
  assert.match(outcome.text, /43 \| evidence-confirmed \| Synthetic queue/);
  assert.ok(elapsed < 18000, "a valid result must return before the native hook deadline");
  assert.equal(syncAclCalls, 0);
  assert.ok(closed, "the optional ACL used an owned child");
  const [code, signal] = await closed;
  assert.equal(code, null);
  assert.equal(signal, "SIGKILL");
  assert.equal(fs.existsSync(dir), false);
});

test("a Windows writer delayed during ACL verification cannot replace a newer slot", {
  skip: process.platform !== "win32", timeout: 20_000,
}, async t => {
  const { dir, store } = fixture(t);
  await store.write(HINT, HINT.createdAt);
  assert.deepEqual(store.read(HINT.createdAt), HINT);
  const [slot] = fs.readdirSync(dir);
  const launch = childProcess.spawn;
  let child: ReturnType<typeof launch> | undefined;
  let readFrame: (() => unknown) | undefined;
  let release: (() => void) | undefined;
  const closed = Promise.withResolvers<unknown[]>();
  t.mock.method(childProcess, "spawn", (file: string, args: string[], options: childProcess.SpawnOptions) => {
    if (child) return launch(file, args, options);
    child = launch(file, args, options);
    const stdinEnd = t.mock.method(child.stdin!, "end");
    readFrame = () => stdinEnd.mock.calls[0]?.arguments[0];
    const emit = child.emit.bind(child);
    child.emit = (event: string | symbol, ...values: unknown[]) => {
      if (event !== "close") return emit(event, ...values);
      release = () => { emit("close", ...values); };
      closed.resolve(values);
      return true;
    };
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const older = store.write({ ...HINT, ids: ["38"] }, HINT.createdAt);
  const newerHint = { ...HINT, ids: ["39"], createdAt: HINT.createdAt + 1 };
  const newer = store.write(newerHint, newerHint.createdAt);
  let temporary: string;
  try {
    assert.deepEqual(await closed.promise, [0, null], "the delayed native helper prepared its file");
    const frame = readFrame?.();
    assert.equal(typeof frame, "string");
    const fields = (frame as string).split("\n");
    assert.deepEqual(fields.slice(0, 3), ["write", dir, slot]);
    assert.match(fields[3], /^[a-f0-9-]{36}$/);
    temporary = path.join(dir, slot + "." + fields[3]);
    assert.equal(fs.statSync(temporary).size, 0, "the older file is still empty before its acknowledgement");
    await newer;
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, slot), "utf8")).ids, ["39"]);
  } finally {
    release?.();
    await Promise.all([older, newer]);
  }
  assert.equal(fs.existsSync(temporary), false, "the older writer cleans up its own prepared file");
  assert.deepEqual(store.read(newerHint.createdAt), newerHint);
  assert.deepEqual(fs.readdirSync(dir), [slot]);
});

test("a Windows cache slot can refresh after the previous writer dies", {
  skip: process.platform !== "win32",
}, async t => {
  const { dir, store } = fixture(t);
  await store.write(HINT, HINT.createdAt);
  const [name] = fs.readdirSync(dir);
  const oldGuard = path.join(dir, name + ".lock");
  const stat = fs.lstatSync(dir, { bigint: true });
  const slot = createHash("sha256").update([stat.dev, stat.ino, name].join(":")).digest("hex");
  const pipe = "\\\\.\\pipe\\kherep-rank-" + slot;
  const owner = spawn(process.execPath, ["--eval", [
    'require("node:fs").mkdirSync(process.argv[1]);',
    'const server = require("node:net").createServer();',
    'server.maxConnections = 0;',
    'server.listen({ path: process.argv[2], exclusive: true }, () => console.log("ready"));',
  ].join("\n"), oldGuard, pipe], { windowsHide: true });
  const exited = once(owner, "close");
  t.after(() => { if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL"); });
  assert.equal(String((await once(owner.stdout, "data"))[0]).trim(), "ready");
  await store.write({ ...HINT, ids: ["38"], createdAt: HINT.createdAt + 1 }, HINT.createdAt + 1);
  assert.deepEqual(store.read(HINT.createdAt + 1), HINT, "a live owner keeps its publication guard");
  owner.kill("SIGKILL");
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  assert.ok(fs.lstatSync(oldGuard).isDirectory(), "the legacy marker survived the hard kill");
  await store.write({ ...HINT, ids: ["39"], createdAt: HINT.createdAt + 1 }, HINT.createdAt + 1);
  assert.deepEqual(store.read(HINT.createdAt + 1)?.ids, ["39"]);
});

test("an older Windows completion starting late leaves the newer same-key rank slot intact", {
  skip: process.platform !== "win32",
}, async t => {
  const { store } = fixture(t);
  const newer = { ...HINT, ids: ["39"], createdAt: HINT.createdAt + 1 };
  await store.write(newer, newer.createdAt);
  await store.write(HINT, newer.createdAt);
  assert.deepEqual(store.read(newer.createdAt), newer);
});

test("Windows cache helper accepts a literal UTF-8 frame and rejects malformed requests", {
  skip: process.platform !== "win32",
}, async t => {
  const { dir, store } = fixture(t, "kherep-cache ü\u0085 \uFFFD fixture-");
  await verifyWindowsCacheFrame(t, dir, store, HINT);
  await verifyLostWindowsFixtureReply(t);
});

test("colliding rank slots never return another query's stored IDs", async t => {
  const { home, store } = fixture(t);
  const slot = (scope: readonly string[]) => createHash("sha256").update(JSON.stringify(scope)).digest("hex").slice(0, 2);
  const scopes = Array.from({ length: 1024 }, (_, index) => [...SCOPE, String(index)]);
  const collision = scopes.find(scope => slot(scope) === slot(SCOPE));
  assert.ok(collision);
  const other = rankingCache(home, collision);
  await store.write(HINT, HINT.createdAt);
  assert.equal(other.read(HINT.createdAt), undefined);
  const swapped = { ...HINT, ids: ["39"], createdAt: HINT.createdAt + 1 };
  await other.write(swapped, swapped.createdAt);
  assert.equal(store.read(swapped.createdAt), undefined);
  assert.deepEqual(other.read(swapped.createdAt), swapped);
});

test("POSIX read rejects an unsafe slot file and a file that changes while it is read", {
  skip: process.platform === "win32",
}, async t => {
  const { dir, store } = fixture(t);
  await store.write(HINT, HINT.createdAt);
  const [name] = fs.readdirSync(dir);
  const slot = path.join(dir, name);
  fs.chmodSync(slot, 0o644);
  assert.equal(store.read(HINT.createdAt), undefined);
  fs.chmodSync(slot, 0o600);
  assert.deepEqual(store.read(HINT.createdAt), HINT);
  // A second link appears after the open, then only after the read.
  const fstat = fs.fstatSync;
  for (const changedCall of [1, 2]) {
    let calls = 0;
    const changed = t.mock.method(fs, "fstatSync", ((fd: number) => {
      const stat = fstat(fd);
      if (++calls === changedCall) stat.nlink = 2;
      return stat;
    }) as typeof fs.fstatSync);
    assert.equal(store.read(HINT.createdAt), undefined);
    assert.equal(calls, changedCall);
    changed.mock.restore();
  }
  assert.deepEqual(store.read(HINT.createdAt), HINT);
});

test("an invalid hint is never written", async t => {
  const { dir, store } = fixture(t);
  await store.write({ ...HINT, ids: [] }, HINT.createdAt);
  assert.equal(fs.existsSync(dir), false);
});

test("POSIX write gives up on an over-deep home and on a failed publication, leaving no temporary file", {
  skip: process.platform === "win32",
}, async t => {
  const { home, dir, store } = fixture(t);
  const deep = path.join(home, ...Array.from({ length: 64 }, () => "d"));
  fs.mkdirSync(deep, { recursive: true, mode: 0o700 });
  await rankingCache(deep, SCOPE).write(HINT, HINT.createdAt);
  assert.equal(fs.existsSync(path.join(deep, ".cache")), false);
  await store.write(HINT, HINT.createdAt);
  assert.deepEqual(store.read(HINT.createdAt), HINT);

  const [name] = fs.readdirSync(dir);
  const slot = path.join(dir, name);
  fs.rmSync(slot);
  fs.mkdirSync(slot, { mode: 0o700 });
  await store.write(HINT, HINT.createdAt);
  assert.deepEqual(fs.readdirSync(dir), [name]);
  assert.equal(store.read(HINT.createdAt), undefined);

  // The temporary file is already gone when its removal is attempted.
  fs.rmdirSync(slot);
  t.mock.method(fs, "renameSync", ((from: fs.PathLike) => {
    fs.rmSync(from);
    throw new Error("synthetic publication failure");
  }) as typeof fs.renameSync);
  await store.write(HINT, HINT.createdAt);
  assert.deepEqual(fs.readdirSync(dir), []);
});

// The Windows guards run on every platform: process.platform reads "win32", and the ACL helper,
// the slot pipe and selected stat results are mocked, so no PowerShell or named pipe runs.
const KEY = createHash("sha256").update(JSON.stringify(SCOPE)).digest("hex");
const SLOT = KEY.slice(0, 2) + ".json";
const ENTRY = JSON.stringify({ key: KEY, ...HINT });
const UNSAFE = "\x01";

type Stat = "directory" | "temporary" | "fstat";
type Fault = readonly [stat: Stat, call: number, change: (stat: fs.BigIntStats) => void];
interface Helper { reply?: string; prepared?: string | null; faults?: readonly Fault[] }

const size = (value: bigint) => (stat: fs.BigIntStats) => { stat.size = value; };
const moved = (stat: fs.BigIntStats) => { stat.ino += 1n; };
const vanished = () => { throw Object.assign(new Error("synthetic lstat failure"), { code: "ENOENT" }); };
const budget = (values: readonly number[]) => {
  let call = 0;
  return () => values[Math.min(call++, values.length - 1)];
};

// Counts the n-th lstat of the cache directory or the prepared file and the n-th bigint fstat.
// The helper creates the cache directory and the prepared file, then replies and closes.
async function whileWindows<T>(t: TestContext, dir: string, helper: Helper, run: () => T) {
  const calls = { spawnSync: [] as string[], frames: [] as string[], servers: 0, kills: 0 };
  const counts: Record<Stat, number> = { directory: 0, temporary: 0, fstat: 0 };
  const fault = (stat: Stat) => {
    const call = ++counts[stat];
    return helper.faults?.find(([kind, n]) => kind === stat && n === call)?.[2];
  };
  const temporary = path.join(dir, SLOT) + ".";
  const { lstatSync, fstatSync } = fs;
  t.mock.method(fs, "lstatSync", ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
    const target = String(file).replace(UNSAFE, "");
    const change = target === dir ? fault("directory") : target.startsWith(temporary) ? fault("temporary") : undefined;
    const stat = Reflect.apply(lstatSync, fs, [target, options]);
    change?.(stat as fs.BigIntStats);
    return stat;
  }) as typeof fs.lstatSync);
  t.mock.method(fs, "fstatSync", ((fd: number, options?: fs.StatOptions) => {
    const change = options?.bigint ? fault("fstat") : undefined;
    const stat = Reflect.apply(fstatSync, fs, [fd, options]);
    change?.(stat as fs.BigIntStats);
    return stat;
  }) as typeof fs.fstatSync);
  t.mock.method(childProcess, "spawnSync", (_file: string, _args: string[], options: { input: string }) => {
    calls.spawnSync.push(options.input);
    return { status: 0, signal: null, stdout: "ok", stderr: "" };
  });
  t.mock.method(childProcess, "spawn", () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { calls.kills++; throw new Error("synthetic kill failure"); },
      unref() {},
    });
    let frame = "";
    child.stdin.setEncoding("utf8").on("data", (chunk: string) => { frame += chunk; });
    child.stdin.once("end", () => setImmediate(() => {
      calls.frames.push(frame);
      const [, directory, slot, nonce] = frame.split("\n");
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (helper.prepared !== null) {
        fs.writeFileSync(path.join(directory, slot + "." + nonce), helper.prepared ?? "", { flag: "wx", mode: 0o600 });
      }
      child.stdout.write(helper.reply ?? "ok");
      setImmediate(() => child.emit("close", 0, null));
    }));
    return child;
  });
  t.mock.method(net, "createServer", () => {
    calls.servers++;
    return { maxConnections: 0, listening: false,
      once() { return this; },
      listen(_options: object, ready: () => void) { this.listening = true; queueMicrotask(ready); return this; },
      close() { this.listening = false; } };
  });
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  syncBuiltinESMExports();
  try {
    return { calls, result: await run() };
  } finally {
    Object.defineProperty(process, "platform", platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

const READS: readonly { name: string; budget?: readonly number[]; unsafe?: true; hit: boolean; checks: number }[] = [
  { name: "a slot checked within the caller's budget is a hit", budget: [1000], hit: true, checks: 1 },
  { name: "an expired budget stops before the ACL check", budget: [0], hit: false, checks: 0 },
  { name: "a budget spent during the ACL check misses", budget: [1000, 0], hit: false, checks: 1 },
  { name: "a control character in the cache path is never sent to the ACL check", unsafe: true, hit: false, checks: 0 },
];

for (const row of READS) {
  test(`Windows read guard: ${row.name}`, async t => {
    const { home, dir } = fixture(t);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, SLOT), ENTRY, { mode: 0o600 });
    const store = rankingCache(row.unsafe ? home + UNSAFE : home, SCOPE, row.budget && budget(row.budget));
    const { calls, result: [control, result] } = await whileWindows(t, dir, {},
      () => [rankingCache(home, SCOPE).read(HINT.createdAt), store.read(HINT.createdAt)]);
    assert.deepEqual(control, HINT, "the faked ACL check accepts the stored slot");
    assert.deepEqual(result, row.hit ? HINT : undefined);
    assert.deepEqual(calls.spawnSync, Array(1 + row.checks).fill(["read", dir, SLOT].join("\n")));
    assert.deepEqual([calls.frames.length, calls.servers], [0, 0]);
  });
}

interface WriteRow extends Helper {
  name: string;
  budget?: readonly number[];
  directory?: true;
  slot?: string;
  published: boolean;
  left: boolean;
  servers: number;
  kills?: number;
}

const WRITES: readonly WriteRow[] = [
  { name: "a prepared file is published under the slot lock", published: true, left: false, servers: 1 },
  { name: "an oversized reply is refused even when the kill fails", reply: "okay", kills: 1, published: false, left: true, servers: 0 },
  { name: "a missing prepared file ends in the optional cache catch", prepared: null, published: false, left: false, servers: 0 },
  { name: "a prepared file that is not empty is never used", prepared: "x", published: false, left: true, servers: 0 },
  { name: "a cache directory replaced during the ACL check is never used", directory: true,
    faults: [["directory", 2, moved]], published: false, left: true, servers: 0 },
  { name: "an opened file that is not empty is removed", faults: [["fstat", 1, size(1n)]], published: false, left: false, servers: 0 },
  { name: "a spent lock budget takes no lock", budget: [1000, 200], published: false, left: false, servers: 0 },
  { name: "a corrupt slot is replaced", slot: "{}", published: true, left: false, servers: 1 },
  { name: "a prepared path that grows before the write is removed",
    faults: [["temporary", 2, size(1n)]], published: false, left: false, servers: 1 },
  { name: "a short write is removed", faults: [["fstat", 3, size(0n)]], published: false, left: false, servers: 1 },
  { name: "a prepared path that changes after the write is removed",
    faults: [["temporary", 3, size(0n)]], published: false, left: false, servers: 1 },
  { name: "a prepared path that cannot be verified again is left in place",
    faults: [["temporary", 2, size(1n)], ["temporary", 3, vanished]], published: false, left: true, servers: 1 },
];

for (const row of WRITES) {
  test(`Windows write guard: ${row.name}`, async t => {
    const { home, dir } = fixture(t);
    const slot = path.join(dir, SLOT);
    if (row.directory || row.slot !== undefined) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (row.slot !== undefined) fs.writeFileSync(slot, row.slot, { mode: 0o600 });
    const store = rankingCache(home, SCOPE, row.budget && budget(row.budget));
    const { calls } = await whileWindows(t, dir, row, () => store.write(HINT, HINT.createdAt));
    assert.equal(calls.frames.length, 1, "the faked ACL helper ran once");
    const [verb, directory, file, nonce] = calls.frames[0].split("\n");
    assert.deepEqual([verb, directory, file], ["write", dir, SLOT]);
    assert.match(nonce, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.deepEqual([calls.spawnSync.length, calls.servers, calls.kills], [0, row.servers, row.kills ?? 0]);
    if (row.published) assert.equal(fs.readFileSync(slot, "utf8"), ENTRY);
    else assert.equal(fs.existsSync(slot), false);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name !== SLOT), row.left ? [SLOT + "." + nonce] : []);
  });
}
