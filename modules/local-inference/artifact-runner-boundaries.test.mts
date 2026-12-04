import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { outputPath, resolveInput } from "./lib/artifact.mts";
import { DEFAULT_CONFIG, loadConfig, run, type Runtime } from "./runner.mts";

function scratch(t: TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "inference-boundaries-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("input reads only regular UTF-8 text within its approved root and byte limit", (t) => {
  const root = scratch(t);
  const approved = path.join(root, "approved");
  fs.mkdirSync(approved);
  const file = path.join(approved, "input.txt");
  const outside = path.join(root, "outside.txt");
  const bytes = Buffer.alloc(500_000, "a");
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(outside, "synthetic");
  assert.deepEqual(resolveInput(file, [approved]), { path: file, size: bytes.length, bytes, content: bytes.toString() });
  assert.throws(() => resolveInput(undefined, [approved]), /requires a path/);
  assert.throws(() => resolveInput(outside, [approved]), /outside approved local roots/);
  assert.throws(() => resolveInput(approved, [approved]), /must be a file/);
  fs.appendFileSync(file, "a");
  assert.throws(() => resolveInput(file, [approved]), /500000 bytes/);
  fs.writeFileSync(file, Buffer.from([0xc3, 0x28]));
  assert.throws(() => resolveInput(file, [approved]), /valid UTF-8/);
});

test("artifact paths resolve missing parents without overwriting or leaving the output root", (t) => {
  const base = scratch(t);
  const root = path.join(base, "artifacts");
  const outside = path.join(base, "other");
  const location = path.join(root, "nested", "another", "out.json");
  assert.equal(outputPath(location, "unused", root), location);
  assert.equal(fs.statSync(path.dirname(location)).isDirectory(), true);
  fs.writeFileSync(location, "existing artifact");
  assert.throws(() => outputPath(location, "unused", root), /already exists/);
  assert.equal(fs.readFileSync(location, "utf8"), "existing artifact");
  assert.throws(() => outputPath(root, "unused", root), /outside KHEREP_LOCAL_OUTPUT_ROOT/);
  assert.throws(() => outputPath(path.join(outside, "out.json"), "unused", root), /outside KHEREP_LOCAL_OUTPUT_ROOT/);
  assert.equal(fs.existsSync(outside), false);
});

test("artifact output refuses a linked root and a parent that resolves outside the root", (t) => {
  const base = scratch(t);
  const root = path.join(base, "artifacts");
  const outside = path.join(base, "other");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const link = path.join(root, "linked");
  // The Windows sandbox denies link creation. Model its resolved path while
  // leaving existence checks and directory creation on the real scratch tree.
  if (process.platform === "win32") {
    fs.mkdirSync(link);
    const realpath = fs.realpathSync;
    t.mock.method(fs, "realpathSync", (file: string) => file === link ? outside : realpath(file));
  } else {
    fs.symlinkSync(outside, link, "dir");
  }
  assert.throws(() => outputPath(undefined, "out", link), /OUTPUT_ROOT may not be a symlink/);
  const escaped = path.join(link, "new", "out.json");
  assert.throws(() => outputPath(escaped, "unused", root), /Output parent escapes/);
  assert.equal(fs.existsSync(path.dirname(escaped)), false);
  assert.deepEqual(fs.readdirSync(outside), []);
});

function runtime(root: string): Runtime {
  return {
    env: {
      HOME: root, KHEREP_PROFILE: "win", KHEREP_WORKSPACE: root,
      KHEREP_CREDENTIALS_ROOT: path.join(root, "credentials"), KHEREP_LOCAL_OUTPUT_ROOT: path.join(root, "output"),
    },
    config: {
      schemaVersion: 2,
      backends: { mac: { engine: "LM Studio", endpoint: "http://127.0.0.1:1234/v1", model: "discover" } },
      profiles: { win: { backends: { mac: { transport: "local" } } }, mac: { backends: {} } },
    },
  };
}

const baseArgs = ["--backend", "mac", "--public", "--task", "Synthetic task"];

test("reasoning mode can use reasoning-only output and binds the returned digest to the artifact", async (t) => {
  const root = scratch(t);
  const response = "Synthetic reasoning";
  const calls: unknown[][] = [];
  const result = await run([...baseArgs, "--mode", "reasoning", "--model", "selected-model", "--reveal-output"], {
    ...runtime(root),
    requestJson: async (url, method, body, timeout) => {
      calls.push([url, method, body, timeout]);
      return url.endsWith("/models") ? { data: [] } : { choices: [{ message: { content: "", reasoning_content: response } }] };
    },
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ["http://127.0.0.1:1234/v1/chat/completions", "POST", {
    model: "selected-model",
    messages: [
      { role: "system", content: "You are a concise local research worker. Return evidence-backed findings." },
      { role: "user", content: "Synthetic task" },
    ],
    temperature: 0.2,
    max_tokens: 8192,
  }, 300_000]);
  const artifact = fs.readFileSync(result.artifact);
  assert.equal(JSON.parse(artifact.toString()).response, response);
  assert.equal(result.response, response);
  assert.equal(result.artifact_sha256, createHash("sha256").update(artifact).digest("hex"));
});

test("missing models and empty completions fail before an artifact is created", async (t) => {
  const root = scratch(t);
  for (const { models, expected, calls } of [
    { models: {}, expected: /no loaded model; inspect/, calls: 1 },
    { models: { data: [{ id: "discovered-model" }] }, expected: /no usable content/, calls: 2 },
  ]) {
    let requests = 0;
    await assert.rejects(run(baseArgs, {
      ...runtime(root),
      requestJson: async (url) => {
        requests++;
        return url.endsWith("/models") ? models : { choices: [] };
      },
    }), expected);
    assert.equal(requests, calls);
    assert.equal(fs.existsSync(path.join(root, "output")), false);
  }
});

test("configuration defaults only when the chosen file is absent", (t) => {
  const file = path.join(scratch(t), "configuration.json");
  const env = { KHEREP_LOCAL_CONFIG: file };
  assert.equal(loadConfig(env), DEFAULT_CONFIG);
  fs.writeFileSync(file, "{");
  assert.throws(() => loadConfig(env), /Cannot load local-inference config/);
  const config = { schemaVersion: 2, backends: {}, profiles: {} };
  fs.writeFileSync(file, JSON.stringify(config));
  assert.deepEqual(loadConfig(env), config);
});

test("the runner entrypoint returns a failure status and sends its diagnostic to stderr", () => {
  const result = spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", path.join(import.meta.dirname, "runner.mts"), "--public",
  ], { env: {
    KHEREP_PROFILE: "win", SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
  }, encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "local-inference failed: --task is required and limited to 2000 characters\n");
});
