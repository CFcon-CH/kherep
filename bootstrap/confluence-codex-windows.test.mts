import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { openWindowsCodexBrowser, windowsCodexGrantPresence, windowsCodexStore } from
  "../modules/atl-jira-brokers/confluence-codex-windows.mts";

// The bootstrap shard exercises the Windows wrapper without a profile or
// native lock timing dependency. The broker suite keeps the real OS tests.
const windowsOnly = { skip: process.platform !== "win32" };
const storageError = { message: "Codex authorization: protected Windows storage is unavailable" };
const browserError = { message: "Codex authorization: could not open the Windows browser" };
const busyError = { message: "Codex authorization: protected storage is busy" };
const busy = () => Object.assign(new Error("synthetic sharing violation"), { code: "EBUSY" });
const syntheticEnvelope = "synthetic-dpapi:";

async function tempDirectory(t: TestContext) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "kherep-windows-wrapper-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function fixture(t: TestContext) {
  const systemRoot = process.env.SystemRoot;
  assert.ok(systemRoot && path.isAbsolute(systemRoot));
  const open = fs.open;
  const held = new Set<string>();
  const lockOptions: { onBusy: () => void; sharedOpenError: Error | undefined } = {
    onBusy: () => {}, sharedOpenError: busy(),
  };
  const exclusiveFlags = constants.O_CREAT | constants.O_RDWR | 0x10000000;
  t.mock.method(fs, "open", async (file: Parameters<typeof open>[0], flags?: string | number, mode?: number | string) => {
    if (typeof file !== "string" || path.basename(file) !== "connection.lock") return open(file, flags, mode);
    if (flags !== exclusiveFlags) {
      if (flags === "r" && held.has(file) && lockOptions.sharedOpenError) throw lockOptions.sharedOpenError;
      return open(file, flags, mode);
    }
    if (held.has(file)) {
      lockOptions.onBusy();
      throw busy();
    }
    held.add(file);
    try {
      const handle = await open(file, constants.O_CREAT | constants.O_RDWR, mode);
      const close = handle.close.bind(handle);
      t.mock.method(handle, "close", async () => {
        try { await close(); } finally { held.delete(file); }
      });
      return handle;
    } catch (error) {
      held.delete(file);
      throw error;
    }
  });

  type Reply = { output: string; exitCode?: number } | { error: "child" | "stdin" };
  const calls: Array<{ operation: string; bytes: Buffer }> = [];
  let nextReply: Reply | undefined;
  let kills = 0;
  t.mock.method(childProcess, "spawn", (exe: string, args: string[], options: childProcess.SpawnOptions) => {
    assert.equal(exe, path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    assert.deepEqual(args.slice(0, -1), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    assert.match(script, /^\$ErrorActionPreference = 'Stop'; /);
    assert.deepEqual(options, {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: 10_000,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot },
    });
    const operation = script.includes("::Unprotect(") ? "Unprotect" : script.includes("::Protect(") ? "Protect" : "Browser";
    if (operation === "Browser") assert.match(script, /UseShellExecute = \$true/);
    else assert.match(script, /\[Security\.Cryptography\.DataProtectionScope\]::CurrentUser/);
    const child = new EventEmitter();
    const stdout = new PassThrough();
    const chunks: Buffer[] = [];
    const stdin = new Writable({ write(chunk: Buffer, _encoding, callback) { chunks.push(chunk); callback(); } });
    stdin.on("finish", () => {
      const input = Buffer.concat(chunks).toString("ascii");
      const bytes = Buffer.from(input, "base64");
      assert.equal(bytes.toString("base64"), input);
      calls.push({ operation, bytes });
      const reply = nextReply;
      nextReply = undefined;
      if (reply && "error" in reply) {
        (reply.error === "child" ? child : stdin).emit("error", new Error("synthetic process details"));
        return;
      }
      if (reply) {
        stdout.end(reply.output);
        child.emit("close", reply.exitCode ?? 0);
        return;
      }
      if (operation === "Protect") stdout.end(Buffer.from(syntheticEnvelope + input).toString("base64"));
      else if (operation === "Unprotect" && bytes.toString().startsWith(syntheticEnvelope))
        stdout.end(bytes.toString().slice(syntheticEnvelope.length));
      else stdout.end();
      child.emit("close", operation === "Unprotect" && !bytes.toString().startsWith(syntheticEnvelope) ? 3 : 0);
    });
    return Object.assign(child, { stdin, stdout, kill: () => { kills++; return true; } });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return {
    lockOptions, calls,
    replyOnce(reply: Reply) { nextReply = reply; },
    get kills() { return kills; },
  };
}

test("Windows wrapper persists only DPAPI output and reads grant presence without changing it", windowsOnly, async t => {
  const home = await tempDirectory(t);
  const powershell = fixture(t);
  const directory = path.join(home, ".kherep", "semantic-luna");
  const file = path.join(directory, "connection.dpapi");
  const store = windowsCodexStore(directory);

  assert.equal(await windowsCodexGrantPresence(home), "missing");
  assert.deepEqual(await fs.readdir(home), []);
  await store.transaction(async tx => assert.equal(await tx.load(), undefined));
  await fs.writeFile(file, "");
  assert.equal(await windowsCodexGrantPresence(home), "missing");
  await assert.rejects(store.transaction(tx => tx.load()), storageError);
  const seed = { hostId: "urn:uuid:00000000-0000-4000-8000-000000000001" };
  await store.transaction(tx => tx.save(seed));
  assert.equal(await windowsCodexGrantPresence(home), "missing");
  const value = { ...seed, credential: {
    clientId: "oaiapp_synthetic", subject: "synthetic-owner", idToken: "synthetic-id",
    accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
    scope: "chatgpt.tokens.use.direct", expiresAt: 1_800_000_000_000,
  } };
  await store.transaction(tx => tx.save(value));
  const bytes = await fs.readFile(file);
  const entries = (await fs.readdir(directory)).sort();
  assert.deepEqual(entries, ["connection.dpapi", "connection.lock"]);
  assert.equal(bytes.toString(), syntheticEnvelope + Buffer.from(JSON.stringify(value)).toString("base64"));
  assert.doesNotMatch(bytes.toString(), /synthetic-access/);
  assert.equal(await windowsCodexGrantPresence(home), "present");
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.deepEqual((await fs.readdir(directory)).sort(), entries);
  const independent = windowsCodexStore(directory);
  await independent.transaction(async tx => assert.deepEqual(await tx.load(), value));
  assert.deepEqual(powershell.calls.map(call => call.operation), ["Protect", "Unprotect", "Protect", "Unprotect", "Unprotect"]);
  assert.deepEqual(powershell.calls[2].bytes, Buffer.from(JSON.stringify(value)));
  assert.deepEqual(powershell.calls[3].bytes, bytes);

  await fs.writeFile(file, "invalid synthetic protected snapshot");
  assert.equal(await windowsCodexGrantPresence(home), "unknown");
  assert.equal(await fs.readFile(file, "utf8"), "invalid synthetic protected snapshot");
  await fs.writeFile(file, Buffer.alloc(96 * 1024 + 1));
  assert.equal(await windowsCodexGrantPresence(home), "missing");
  await assert.rejects(store.transaction(tx => tx.load()), storageError);
  assert.equal(await windowsCodexGrantPresence("relative-synthetic"), "unknown");
  await assert.rejects(windowsCodexStore("relative-synthetic").transaction(async () => assert.fail("relative store admitted")), storageError);
});

test("Windows wrapper refuses incompatible or contended markers and releases the lock after failures", windowsOnly, async t => {
  const directory = await tempDirectory(t);
  const { lockOptions } = fixture(t);
  const marker = path.join(directory, "connection.lock");
  const rejectAction = async () => assert.fail("transaction admitted");
  const first = windowsCodexStore(directory);
  const second = windowsCodexStore(directory);

  await fs.writeFile(marker, "synthetic marker");
  await assert.rejects(first.transaction(rejectAction), storageError);
  assert.equal(await fs.readFile(marker, "utf8"), "synthetic marker");
  await fs.rm(marker);
  await fs.mkdir(marker);
  await assert.rejects(first.transaction(rejectAction), storageError);
  assert.deepEqual(await fs.readdir(marker), []);
  await fs.rmdir(marker);

  lockOptions.sharedOpenError = undefined;
  await assert.rejects(first.transaction(rejectAction), storageError);
  lockOptions.sharedOpenError = Object.assign(new Error("synthetic marker read failure"), { code: "EACCES" });
  await assert.rejects(first.transaction(rejectAction), storageError);
  lockOptions.sharedOpenError = busy();
  await first.transaction(async () => {
    const controller = new AbortController();
    const reason = new Error("synthetic cancellation");
    lockOptions.onBusy = () => controller.abort(reason);
    await assert.rejects(second.transaction(rejectAction, controller.signal), { name: "AbortError", cause: reason });
    await assert.rejects(second.transaction(rejectAction, controller.signal), reason);
    await assert.rejects(second.transaction(rejectAction), busyError);
  });
  assert.equal((await fs.readFile(marker)).byteLength, 0);
  const failingClose = windowsCodexStore(directory, async handle => {
    await handle.close();
    throw new Error("synthetic close details");
  });
  for (const primary of [new Error("synthetic action failure"), null, undefined]) {
    await assert.rejects(failingClose.transaction(async () => { throw primary; }),
      observed => Object.is(observed, primary));
  }
  await assert.rejects(failingClose.transaction(async () => "synthetic success"), storageError);
  assert.equal(await second.transaction(async () => "recovered"), "recovered");
});

test("Windows wrapper fails closed on malformed protection and failed atomic replacement", windowsOnly, async t => {
  const directory = await tempDirectory(t);
  const powershell = fixture(t);
  const file = path.join(directory, "connection.dpapi");
  const store = windowsCodexStore(directory);
  const original = { token: "synthetic-original" };
  await store.transaction(tx => tx.save(original));
  const bytes = await fs.readFile(file);
  const replace = () => store.transaction(tx => tx.save({ token: "synthetic-replacement" }));
  for (const output of ["not base64", "=", Buffer.alloc(96 * 1024 + 1).toString("base64"), "A".repeat(2 * 96 * 1024 + 1)]) {
    powershell.replyOnce({ output });
    await assert.rejects(replace(), storageError);
    assert.deepEqual(await fs.readFile(file), bytes);
  }
  assert.equal(powershell.kills, 1);
  await assert.rejects(store.transaction(tx => tx.save("A".repeat(96 * 1024))), storageError);
  const rename = t.mock.method(fs, "rename", async () => { throw new Error("synthetic replacement failure"); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(replace(), storageError);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.deepEqual((await fs.readdir(directory)).sort(), ["connection.dpapi", "connection.lock"]);
  await store.transaction(async tx => assert.deepEqual(await tx.load(), original));
});

test("Windows wrapper validates browser requests and sanitizes process failures", windowsOnly, async t => {
  const powershell = fixture(t);
  for (const url of ["https://example.invalid/api/accounts/authorize", "https://auth.openai.com/other",
    "https://synthetic@auth.openai.com/api/accounts/authorize", "https://:synthetic@auth.openai.com/api/accounts/authorize",
    "https://auth.openai.com/api/accounts/authorize#synthetic",
    "https://auth.openai.com/api/accounts/authorize?id_token_hint=synthetic"]) {
    await assert.rejects(openWindowsCodexBrowser(url), browserError);
  }
  assert.equal(powershell.calls.length, 0);
  const url = "https://auth.openai.com/api/accounts/authorize?state=synthetic";
  const systemRoot = process.env.SystemRoot!;
  try {
    delete process.env.SystemRoot;
    await assert.rejects(openWindowsCodexBrowser(url), browserError);
  } finally {
    process.env.SystemRoot = systemRoot;
  }
  assert.equal(powershell.calls.length, 0);
  await openWindowsCodexBrowser(url);
  for (const reply of [{ output: "", exitCode: 3 }, { error: "child" }, { error: "stdin" }] as const) {
    powershell.replyOnce(reply);
    await assert.rejects(openWindowsCodexBrowser(url), browserError);
  }
  assert.deepEqual(powershell.calls, Array.from({ length: 4 }, () => ({ operation: "Browser", bytes: Buffer.from(url) })));
});
