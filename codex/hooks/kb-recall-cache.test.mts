import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";

import { rankingCache } from "./kb-recall-cache.mts";

const HINT = { binding: "e".repeat(64), ids: ["37"], truncated: true, createdAt: 2_000_000 };
const SCOPE = ["synthetic workspace", "SYNTH", "model", "synthetic installation", "synthetic query"];

function fixture(t: TestContext) {
  const area = path.resolve(import.meta.dirname, "../../.kherep");
  fs.mkdirSync(area, { recursive: true, mode: 0o700 });
  const home = fs.mkdtempSync(path.join(area, "kherep-cache-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".cache", "kherep-recall-rankings");
  return { home, dir, store: rankingCache(home, SCOPE) };
}

test("rank slots are isolated by backend, query and installation and expire against the original completion time", t => {
  const { home, dir, store } = fixture(t);
  store.write(HINT, HINT.createdAt);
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

test("unsafe native permissions cannot produce a hit or overwrite the old slot", t => {
  const { dir, store } = fixture(t);
  store.write(HINT, HINT.createdAt);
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
  store.write({ ...HINT, ids: ["38"] }, HINT.createdAt);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("the native store never follows a junction or symlink to another directory", t => {
  const { home, store } = fixture(t);
  const destination = path.join(home, "synthetic-target");
  fs.mkdirSync(destination);
  fs.symlinkSync(destination, path.join(home, ".cache"), process.platform === "win32" ? "junction" : "dir");
  store.write(HINT, HINT.createdAt);
  assert.equal(store.read(HINT.createdAt), undefined);
  assert.deepEqual(fs.readdirSync(destination), []);
});

test("concurrent native writes publish one complete record", async t => {
  const { home, dir, store } = fixture(t);
  store.write(HINT, HINT.createdAt);
  assert.deepEqual(store.read(HINT.createdAt), HINT);
  const source = pathToFileURL(path.join(import.meta.dirname, "kb-recall-cache.mts")).href;
  const write = (id: string) => new Promise<void>((resolve, reject) => {
    const hint = { ...HINT, ids: [id] };
    const child = spawn(process.execPath, ["--input-type=module", "--eval",
      `import { rankingCache } from ${JSON.stringify(source)}; rankingCache(${JSON.stringify(home)}, ${JSON.stringify(SCOPE)}).write(${JSON.stringify(hint)}, ${HINT.createdAt});`],
    { stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error("synthetic writer failed")));
  });
  await Promise.all([write("38"), write("39")]);
  const result = store.read(HINT.createdAt);
  assert.ok(result && ["38", "39"].includes(result.ids[0]));
  assert.deepEqual(fs.readdirSync(dir).map(name => /\.json$/.test(name)), [true]);
});
