import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { CLAUDE_CLIENT_GRAPH, stageClaudeClient, verifyClaudeClient } from "./claude-mcp-client.mts";

const SCRIPT = path.join(import.meta.dirname, "claude-mcp-client.mts");

function temporary(t: test.TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-claude-client-edges-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { clientRoot: path.join(root, "client"), configRoot: path.join(root, "config"), nodeCommand: process.execPath };
  return { root, options };
}

function staged(t: test.TestContext) {
  const { root, options } = temporary(t);
  const outputRoot = path.join(root, "candidate");
  stageClaudeClient({ ...options, outputRoot });
  const manifestFile = path.join(outputRoot, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
  const rewrite = (value: Record<string, unknown>) => fs.writeFileSync(manifestFile, `${JSON.stringify(value, null, 2)}\n`);
  return { root, outputRoot, manifest, rewrite, options };
}

function run(t: test.TestContext, args: string[]) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-claude-client-cli-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, ...args], { cwd, encoding: "utf8", timeout: 20_000, windowsHide: true,
    env: { ...process.env } });
  assert.ifError(result.error);
  return result;
}

test("staging refuses a relative or existing output root and a source root that is not a directory", t => {
  const { root, options } = temporary(t);
  assert.throws(() => stageClaudeClient({ ...options, outputRoot: "relative-candidate" }), /output root must be absolute/);
  assert.throws(() => stageClaudeClient({ ...options, outputRoot: root }), /must not already exist/);
  const file = path.join(root, "source-file");
  fs.writeFileSync(file, "");
  assert.throws(() => stageClaudeClient({ ...options, outputRoot: path.join(root, "a"), sourceRoot: file }), /real directory/);
  const empty = path.join(root, "source");
  fs.mkdirSync(path.join(empty, "protocol.mts"), { recursive: true });
  assert.throws(() => stageClaudeClient({ ...options, outputRoot: path.join(root, "b"), sourceRoot: empty }),
    /unsafe or missing client source: protocol\.mts/);
  for (const relative of CLAUDE_CLIENT_GRAPH.filter(entry => !entry.startsWith("node/"))) {
    fs.rmSync(path.join(empty, relative), { recursive: true, force: true });
    fs.copyFileSync(path.join(import.meta.dirname, "..", relative), path.join(empty, relative));
  }
  fs.writeFileSync(path.join(empty, "node"), "a file where a directory belongs");
  assert.throws(() => stageClaudeClient({ ...options, outputRoot: path.join(root, "c"), sourceRoot: empty }),
    /symlink ancestor: node\/config\.mts/);
  assert.equal(fs.existsSync(path.join(root, "a")) || fs.existsSync(path.join(root, "b")) || fs.existsSync(path.join(root, "c")), false);
});

test("verification refuses a relative root, a file root and a manifest that is not a regular file", t => {
  const { root } = temporary(t);
  assert.throws(() => verifyClaudeClient("relative-client"), /client root must be absolute/);
  const file = path.join(root, "file-root");
  fs.writeFileSync(file, "");
  assert.throws(() => verifyClaudeClient(file), /real directory/);
  fs.mkdirSync(path.join(root, "client", "manifest.json"), { recursive: true });
  assert.throws(() => verifyClaudeClient(path.join(root, "client")), /manifest is not a regular file/);
});

test("verification refuses each malformed manifest field and a reordered fixed graph", t => {
  const { outputRoot, manifest, rewrite } = staged(t);
  const invalid: Array<Record<string, unknown>> = [
    { schemaVersion: 2 }, { name: "other-client" }, { graph: "protocol.mts" }, { directories: null }, { files: null },
    { files: "none" }, { clientRoot: 1 }, { configRoot: false }, { nodeCommand: [] },
  ];
  for (const change of invalid) {
    rewrite({ ...manifest, ...change });
    assert.throws(() => verifyClaudeClient(outputRoot), /invalid client manifest/, JSON.stringify(change));
  }
  rewrite({ ...manifest, graph: [...CLAUDE_CLIENT_GRAPH].reverse() });
  assert.throws(() => verifyClaudeClient(outputRoot), /unmanaged client content in manifest graph/);
  rewrite({ ...manifest, nodeCommand: "relative-node" });
  assert.throws(() => verifyClaudeClient(outputRoot), /node command must be absolute/);
});

test("verification refuses undeclared directories, a non-hex digest and drifted bytes", t => {
  const { outputRoot, manifest, rewrite } = staged(t);
  rewrite({ ...manifest, directories: [...(manifest.directories as string[]), "extra"] });
  assert.throws(() => verifyClaudeClient(outputRoot), /unmanaged client content in directories/);
  rewrite({ ...manifest, directories: (manifest.directories as string[]).slice(1) });
  assert.throws(() => verifyClaudeClient(outputRoot), /unmanaged client content in directories/);
  const files = manifest.files as Record<string, string>;
  rewrite({ ...manifest, files: { ...files, "mcp.json": "Z".repeat(64) } });
  assert.throws(() => verifyClaudeClient(outputRoot), /client drift: mcp\.json/);
  rewrite({ ...manifest, files: { ...files, "mcp.json": "0".repeat(64) } });
  assert.throws(() => verifyClaudeClient(outputRoot), /client drift: mcp\.json/);
  rewrite(manifest);
  fs.mkdirSync(path.join(outputRoot, "plugin", "extra"));
  assert.throws(() => verifyClaudeClient(outputRoot), /unmanaged client content in directories/);
});

test("verification refuses a symlinked or special entry measured by lstat", t => {
  const { outputRoot } = staged(t);
  const target = path.join(outputRoot, "mcp.json");
  const real = fs.lstatSync;
  for (const [kind, pattern] of [["symlink", /must not contain symlinks: mcp\.json/], ["special", /unsupported entry: mcp\.json/]] as const) {
    const lstat = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
      const stat = Reflect.apply(real, fs, args) as fs.Stats;
      if (String(args[0]) !== target) return stat;
      return Object.assign(Object.create(stat) as fs.Stats, { isSymbolicLink: () => kind === "symlink", isDirectory: () => false,
        isFile: () => false });
    });
    try { assert.throws(() => verifyClaudeClient(outputRoot), pattern); } finally { lstat.mock.restore(); }
  }
  assert.equal(verifyClaudeClient(outputRoot).files > 0, true);
});

test("the command line prints usage, stages, verifies and fails closed on invalid arguments", t => {
  const { root, options } = temporary(t);
  for (const args of [[], ["--help"]]) {
    const help = run(t, args);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^Usage: claude-mcp-client\.mts stage --output-root ABS/);
  }
  const outputRoot = path.join(root, "candidate");
  const stage = run(t, ["stage", "--output-root", outputRoot, "--client-root", options.clientRoot,
    "--config-root", options.configRoot, "--node", options.nodeCommand]);
  assert.equal(stage.status, 0, stage.stderr);
  const identity = JSON.parse(stage.stdout) as { manifestSha256: string; files: number };
  assert.deepEqual(identity, verifyClaudeClient(outputRoot));
  const verify = run(t, ["verify", "--client-root", outputRoot]);
  assert.deepEqual(JSON.parse(verify.stdout), identity);
  const expected = run(t, ["verify", "--client-root", outputRoot, "--expected-client-root", options.clientRoot]);
  assert.deepEqual(JSON.parse(expected.stdout), identity);
  const refused: string[][] = [
    ["verify"], ["verify", "--client-root"], ["verify", "--client-root", outputRoot, "--client-root", outputRoot],
    ["verify", "--client-root", outputRoot, "--other", "x"], ["verify", "--expected-client-root", outputRoot, "--other", "x"],
    ["verify", "client-root", outputRoot], ["verify", "--client-root", "--node"], ["stage", "--output-root", outputRoot],
    ["unknown", "--client-root", outputRoot],
  ];
  for (const args of refused) {
    const result = run(t, args);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "invalid arguments\n", args.join(" "));
  }
  const missing = run(t, ["verify", "--client-root", path.join(root, "absent")]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
});

test("importing the module beside a missing entry script runs nothing", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-claude-client-import-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", pathToFileURL(SCRIPT).href, "-e", "process.stdout.write('imported')",
    "missing-entry.mts"], { cwd, encoding: "utf8", timeout: 20_000, windowsHide: true, env: { ...process.env } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "imported");
});
