import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { main } from "./cli.mts";

// In-process dispatch against a temporary config root; console output is captured and restored.
function isolated(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-node-cli-edges-"));
  const previous = process.env.KHEREP_CONFIG_DIR;
  process.env.KHEREP_CONFIG_DIR = root;
  const errors: string[] = [];
  const error = t.mock.method(console, "error", (value: unknown) => { errors.push(String(value)); });
  t.after(() => {
    error.mock.restore();
    if (previous === undefined) delete process.env.KHEREP_CONFIG_DIR;
    else process.env.KHEREP_CONFIG_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, errors };
}

test("an unknown top-level group prints the usage and exits 2 without touching the config root", async t => {
  const { root, errors } = isolated(t);
  assert.equal(await main(["synthetic-group"]), 2);
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /kherep-node node onboard/);
  assert.match(errors[0] ?? "", /kherep-node service install/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("the service group is parsed by the service CLI before any service state is read", async t => {
  const { root } = isolated(t);
  await assert.rejects(main(["service", "synthetic-action"]), /usage:\n {2}kherep-node service install/);
  await assert.rejects(main(["service"]), /usage:/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("node onboard without a URL prints the usage even when an enrollment code is present", async t => {
  const { errors } = isolated(t);
  assert.equal(await main(["node", "onboard", "--code", "synthetic-code"]), 2);
  assert.match(errors[0] ?? "", /kherep-node node onboard --url/);
});

test("a bare task command goes to the task parser, not to task control, and prints the task usage", async t => {
  const { root, errors } = isolated(t);
  assert.equal(await main(["task"]), 2);
  assert.match(errors[0] ?? "", /kherep-node task done/);
  assert.doesNotMatch(errors[0] ?? "", /kherep-node node onboard/);
  assert.deepEqual(fs.readdirSync(root), []);
});

// Imported (not started) under -e, process.argv[1] names an entry that does not exist: the
// module is not main, its failed realpath counts as "not main", and nothing runs or prints.
test("importing the CLI beside a missing entry script neither runs nor reports anything", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-node-cli-entry-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cli = pathToFileURL(path.join(import.meta.dirname, "cli.mts")).href;
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", cli, "-e", "process.stdout.write('imported')", "missing-entry.mts"],
    { cwd, encoding: "utf8", timeout: 20_000, windowsHide: true, env: { ...process.env, KHEREP_CONFIG_DIR: cwd } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "imported");
  assert.equal(result.stderr, "");
});
