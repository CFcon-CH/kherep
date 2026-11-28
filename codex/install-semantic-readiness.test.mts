import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { windowsLunaStore } from "../modules/atl-jira-brokers/confluence-luna-windows.mts";
import { installFromCli } from "./install.mts";
import { fixtureModelOptions } from "./lib/model-policy.fixture.mts";
import { workingTreeReader } from "./lib/model-selection-git.mts";

test("native Windows Codex projection warns once for an absent or unusable app session", {
  skip: process.platform !== "win32",
}, async (t) => {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-terra-readiness-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const osHome = path.join(directory, "windows-account");
  const sessionDirectory = path.join(osHome, ".kherep", "semantic-luna");
  const session = path.join(sessionDirectory, "connection.dpapi");
  const registry = path.join(directory, "synthetic-registry.json");
  fs.writeFileSync(registry, '{"mcpServers":{}}');
  fs.mkdirSync(osHome);
  const code = workingTreeReader(path.resolve(import.meta.dirname, ".."));
  const git = { head: () => "a".repeat(40), at: () => code, workingTree: () => code, assertClean() {} };
  const codexHome = path.join(directory, "codex-home");
  const workspace = path.join(directory, "workspace");
  const logs: string[] = [];
  const previous = process.env.KHEREP_SEMANTIC_BACKEND;
  t.after(() => {
    if (previous === undefined) delete process.env.KHEREP_SEMANTIC_BACKEND;
    else process.env.KHEREP_SEMANTIC_BACKEND = previous;
  });
  const project = async (backend?: string) => {
    if (backend === undefined) delete process.env.KHEREP_SEMANTIC_BACKEND;
    else process.env.KHEREP_SEMANTIC_BACKEND = backend;
    logs.length = 0;
    const result = await installFromCli({
      ...fixtureModelOptions(), modelSelectionGit: git,
      homeDir: osHome, codexHome, workspace, claudeRegistryFile: registry,
      claudeConfigDir: path.join(directory, "empty-claude"), nodePath: process.execPath,
      skipPluginRegistration: true, resolveRegistryRuntime: () => ({}), log: line => logs.push(line),
      controlPlaneOutbox: path.join(directory, "outbox"),
    }, async () => assert.fail("test attempted catalog access"));
    assert.equal(result.codexHome, codexHome);
    return logs.filter(line => line.startsWith("install: WARNING Codex Terra"));
  };

  const missing = await project();
  assert.equal(missing.length, 1);
  assert.match(missing[0], /node modules\/atl-jira-brokers\/confluence-luna-cli\.mts consent/);
  assert.match(missing[0], /configured knowledge space.*query.*titles.*excerpts/);
  assert.ok(fs.existsSync(path.join(workspace, "tools", "atl-confluence.mts")));
  assert.equal(fs.existsSync(sessionDirectory), false);

  fs.mkdirSync(sessionDirectory, { recursive: true });
  fs.writeFileSync(session, "");
  assert.equal((await project("model")).length, 1);
  assert.deepEqual(await project("twg"), []);

  const seed = { hostId: "urn:uuid:00000000-0000-4000-8000-000000000001" };
  const store = windowsLunaStore(sessionDirectory);
  await store.transaction(tx => tx.save(seed));
  const seeded = fs.readFileSync(session);
  assert.equal((await project()).length, 1, "a durable host seed alone has no grant");
  assert.deepEqual(fs.readFileSync(session), seeded);

  const state = { ...seed, credential: {
    clientId: "oaiapp_synthetic", subject: "synthetic-owner", idToken: "synthetic-id",
    accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
    scope: "chatgpt.tokens.use.direct", expiresAt: 1_800_000_000_000,
  } };
  await store.transaction(tx => tx.save(state));
  const granted = fs.readFileSync(session);
  assert.deepEqual(await project(), []);
  assert.deepEqual(fs.readFileSync(session), granted);

  fs.writeFileSync(session, "invalid synthetic protected snapshot");
  assert.deepEqual(await project(), [], "unreadable state remains unknown");
  assert.equal(fs.readFileSync(session, "utf8"), "invalid synthetic protected snapshot");
});

test("Darwin install gives a static Terra setup hint and does not create OS account state", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-terra-mac-readiness-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const homeDir = path.join(directory, "os-account"), codexHome = path.join(directory, "codex-home");
  const registry = path.join(directory, "synthetic-registry.json"), workspace = path.join(directory, "workspace");
  fs.mkdirSync(homeDir);
  fs.writeFileSync(registry, '{"mcpServers":{}}', { mode: 0o600 });
  const code = workingTreeReader(path.resolve(import.meta.dirname, ".."));
  const git = { head: () => "a".repeat(40), at: () => code, workingTree: () => code, assertClean() {} };
  const saved = process.env.KHEREP_SEMANTIC_BACKEND;
  t.after(() => {
    if (saved === undefined) delete process.env.KHEREP_SEMANTIC_BACKEND;
    else process.env.KHEREP_SEMANTIC_BACKEND = saved;
  });
  async function project(backend: string) {
    process.env.KHEREP_SEMANTIC_BACKEND = backend;
    const logs: string[] = [];
    await installFromCli({
      ...fixtureModelOptions(), modelSelectionGit: git, platform: "darwin",
      homeDir, codexHome, workspace, claudeRegistryFile: registry,
      claudeConfigDir: path.join(directory, "empty-claude"), nodePath: process.execPath,
      skipPluginRegistration: true, resolveRegistryRuntime: () => ({}), log: line => logs.push(line),
      controlPlaneOutbox: path.join(directory, "outbox"),
    }, async () => assert.fail("test attempted catalog access"));
    assert.deepEqual(fs.readdirSync(homeDir), []);
    return logs.filter(line => /Codex Terra.*macOS/.test(line));
  }
  const model = await project("model");
  assert.equal(model.length, 1);
  assert.match(model[0], /Keychain.*consent/);
  assert.deepEqual(await project("twg"), []);
});
