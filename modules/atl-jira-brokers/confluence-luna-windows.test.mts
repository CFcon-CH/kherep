import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("the documented CLI has offline help and refuses arbitrary probe inputs", () => {
  const entry = path.join(import.meta.dirname, "confluence-luna-cli.mts");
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
  const { windowsLunaStore } = await import("./confluence-luna-windows.mts");
  const dir = await mkdtemp(path.join(tmpdir(), "kherep-luna-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = windowsLunaStore(dir);
  const second = windowsLunaStore(dir);
  const value = { token: "synthetic-protected-value" };
  await first.transaction(async (tx) => assert.equal(await tx.load(), undefined));
  await first.transaction(async (tx) => tx.save(value));
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  const bytes = await readFile(path.join(dir, files[0]));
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
});
