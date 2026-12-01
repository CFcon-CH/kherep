import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import test from "node:test";

test("the documented CLI has offline help and refuses arbitrary probe inputs", () => {
  const entry = path.join(import.meta.dirname, "confluence-codex-cli.mts");
  const help = spawnSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /consent \| probe/);
  const bad = spawnSync(process.execPath, [entry, "probe", "PRIVATE-MARKER"], { encoding: "utf8" });
  assert.equal(bad.status, 2, bad.stderr);
  assert.doesNotMatch(bad.stdout + bad.stderr, /PRIVATE-MARKER/);
});

test("Windows storage protects bytes at rest, locks across independent stores, and survives failed updates", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { windowsCodexGrantPresence, windowsCodexStore } = await import("./confluence-codex-windows.mts");
  const dir = await mkdtemp(path.join(tmpdir(), "kherep-codex-store-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = windowsCodexStore(dir);
  const second = windowsCodexStore(dir);
  const value = { token: "synthetic-protected-value" };
  await first.transaction(async (tx) => assert.equal(await tx.load(), undefined));
  await first.transaction(async (tx) => tx.save(value));
  const files = await readdir(dir);
  assert.deepEqual(files.sort(), ["connection.dpapi", "connection.lock"]);
  const bytes = await readFile(path.join(dir, "connection.dpapi"));
  assert.doesNotMatch(bytes.toString(), /synthetic-protected-value/);
  assert.notEqual(bytes.toString("base64"), Buffer.from(JSON.stringify(value)).toString("base64"));
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const locked = first.transaction(async () => { entered(); await held; });
  try {
    await ready;
    await assert.rejects(second.transaction(async () => assert.fail("lock is shared")), /storage is busy/);
  } finally { release(); await locked; }
  await assert.rejects(first.transaction(async () => { throw new Error("synthetic failure"); }), /synthetic failure/);
  await second.transaction(async (tx) => assert.deepEqual(await tx.load(), value));
  await second.transaction(async (tx) => tx.save({ token: "synthetic-replacement" }));
  await first.transaction(async (tx) => assert.deepEqual(await tx.load(), { token: "synthetic-replacement" }));

  await t.test("lock close failure preserves the action rejection and sanitizes cleanup-only failure", async (t) => {
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), "kherep-lock-close-")));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const failingClose = windowsCodexStore(directory, async (handle) => {
      await handle.close();
      throw new Error("synthetic native close details");
    });
    for (const primary of [new Error("synthetic action failure"), null, undefined]) {
      await assert.rejects(failingClose.transaction(async () => { throw primary; }),
        (observed) => Object.is(observed, primary));
    }

    const controller = new AbortController();
    await assert.rejects(failingClose.transaction(async () => {
      controller.abort();
      controller.signal.throwIfAborted();
    }, controller.signal), (observed) => observed === controller.signal.reason);

    await assert.rejects(failingClose.transaction(async () => "synthetic success"), {
      message: "Codex authorization: protected Windows storage is unavailable",
    });
    assert.equal(await windowsCodexStore(directory).transaction(async () => "synthetic success"), "synthetic success");
  });

  await t.test("grant presence distinguishes missing, granted and unreadable snapshots without changing them", async (t) => {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), "kherep-grant-presence-")));
    t.after(() => rm(home, { recursive: true, force: true }));
    const directory = path.join(home, ".kherep", "semantic-luna");
    const file = path.join(directory, "connection.dpapi");
    assert.equal(await windowsCodexGrantPresence(home), "missing");
    assert.deepEqual(await readdir(home), [], "a presence check must never create the store");

    async function expectVerdict(text: "missing" | "present" | "unknown") {
      const bytes = await readFile(file);
      const entries = (await readdir(directory)).sort();
      assert.equal(await windowsCodexGrantPresence(home), text);
      assert.deepEqual(await readFile(file), bytes);
      assert.deepEqual((await readdir(directory)).sort(), entries);
    }

    await mkdir(directory, { recursive: true });
    await writeFile(file, "");
    await expectVerdict("missing");

    const store = windowsCodexStore(directory);
    const seed = { hostId: "urn:uuid:00000000-0000-4000-8000-000000000001" };
    await store.transaction(tx => tx.save(seed));
    await expectVerdict("missing");

    await store.transaction(tx => tx.save({ ...seed, credential: {
      clientId: "oaiapp_synthetic", subject: "synthetic-owner", idToken: "synthetic-id",
      accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
      scope: "chatgpt.tokens.use.direct", expiresAt: 1_800_000_000_000,
    } }));
    await expectVerdict("present");

    await writeFile(file, "invalid synthetic protected snapshot");
    await expectVerdict("unknown");
  });
});

const childSource = `
  const [module, directory, legacy] = process.argv.slice(1);
  const hold = async () => {
    process.send("ready");
    await new Promise(() => process.on("message", () => process.exit(19)));
  };
  if (legacy === "legacy") {
    const { open } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const owner = await open(join(directory, "connection.lock"), "wx");
    await hold();
    await owner.close();
  } else {
    const { windowsCodexStore } = await import(module);
    await windowsCodexStore(directory).transaction(hold);
  }
`;

for (const mode of ["kernel", "legacy"]) {
  test("Windows store excludes a live " + mode + " process and recovers its marker after exit", {
    skip: process.platform !== "win32",
  }, async t => {
    const { windowsCodexStore } = await import("./confluence-codex-windows.mts");
    const directory = await mkdtemp(path.join(tmpdir(), "terra-kernel-lock-"));
    const module = pathToFileURL(path.join(import.meta.dirname, "confluence-codex-windows.mts")).href;
    const child = spawn(process.execPath, ["--input-type=module", "-e", childSource, module, directory, mode], {
      windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const exited = once(child, "exit");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      await rm(directory, { recursive: true, force: true });
    });
    const ready = await once(child, "message", { signal: AbortSignal.timeout(8_000) });
    assert.equal(ready[0], "ready");
    const store = windowsCodexStore(directory);
    const aborted = AbortSignal.timeout(100);
    await assert.rejects(store.transaction(async () => assert.fail("contender admitted"), aborted));
    assert.equal(aborted.aborted, true, "contention waited for cancellation");
    const started = performance.now();
    await assert.rejects(store.transaction(async () => assert.fail("contender admitted")), /storage is busy/);
    assert.ok(performance.now() - started >= 1_500 && performance.now() - started < 7_000, "busy wait was bounded");
    assert.equal(child.exitCode, null);
    child.send("exit");
    assert.deepEqual(await exited, [19, null]);
    assert.equal(await store.transaction(async () => "recovered"), "recovered");
    assert.equal((await readFile(path.join(directory, "connection.lock"))).byteLength, 0);
  });
}

test("Windows store preserves an unexpected nonempty marker and a directory marker", {
  skip: process.platform !== "win32",
}, async t => {
  const { windowsCodexStore } = await import("./confluence-codex-windows.mts");
  const directory = await mkdtemp(path.join(tmpdir(), "terra-foreign-marker-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const marker = path.join(directory, "connection.lock");
  const store = windowsCodexStore(directory);
  await writeFile(marker, "synthetic marker");
  await assert.rejects(store.transaction(async () => assert.fail("unexpected marker admitted")), /storage is unavailable/);
  assert.equal(await readFile(marker, "utf8"), "synthetic marker");
  await rm(marker);
  await mkdir(marker);
  await assert.rejects(store.transaction(async () => assert.fail("directory marker admitted")), /storage is unavailable/);
  assert.deepEqual(await readdir(marker), []);
});

test("Windows browser validation precedes a bounded synthetic PowerShell launch", {
  skip: process.platform !== "win32",
}, async t => {
  const { openWindowsCodexBrowser, windowsCodexGrantPresence, windowsCodexStore } = await import("./confluence-codex-windows.mts");
  const run = childProcess.spawn;
  let refuse = false;
  const launch = t.mock.method(childProcess, "spawn", ((file: string, args: string[], options: childProcess.SpawnOptions) => {
    assert.equal(path.basename(file).toLowerCase(), "powershell.exe");
    assert.deepEqual(args.slice(0, -1), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    assert.match(Buffer.from(args.at(-1)!, "base64").toString("utf16le"), /UseShellExecute = \$true/);
    assert.deepEqual(Object.keys(options.env ?? {}).sort(), ["SystemRoot", "WINDIR"]);
    assert.equal(options.windowsHide, true);
    return run(process.execPath, ["--input-type=commonjs", "-e",
      "process.stdin.resume(); process.stdin.on('end', () => { process.exitCode = " + (refuse ? "3" : "0") + "; });"],
    { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  for (const url of ["https://example.invalid/api/accounts/authorize", "https://auth.openai.com/other",
    "https://synthetic@auth.openai.com/api/accounts/authorize", "https://:synthetic@auth.openai.com/api/accounts/authorize",
    "https://auth.openai.com/api/accounts/authorize#synthetic",
    "https://auth.openai.com/api/accounts/authorize?id_token_hint=synthetic"]) {
    await assert.rejects(openWindowsCodexBrowser(url), /could not open the Windows browser/);
  }
  assert.equal(launch.mock.callCount(), 0);
  const allowed = "https://auth.openai.com/api/accounts/authorize?state=synthetic";
  await openWindowsCodexBrowser(allowed);
  refuse = true;
  await assert.rejects(openWindowsCodexBrowser(allowed), /could not open the Windows browser/);
  assert.equal(launch.mock.callCount(), 2);

  assert.equal(await windowsCodexGrantPresence("relative-synthetic"), "unknown");
  await assert.rejects(windowsCodexStore("relative-synthetic").transaction(async () => assert.fail("relative store admitted")),
    /protected Windows storage is unavailable/);
});
