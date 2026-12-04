import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { install, installFromCli, parseArgs, resolveWorkspace, type InstallOptions } from "./install.mts";
import { withoutTypeStrippingWarning } from "./install.fixture.mts";
import { fixtureModelOptions } from "./lib/model-policy.fixture.mts";
import { workingTreeReader } from "./lib/model-selection-git.mts";

// Issue #1072. Installer paths the platform-bound and fixture-bound tests leave
// out: the Windows Terra warning on any host, an unsupported stdio source, the
// advisor capacity target check, the remaining CLI flags and the CLI rejection.

function restoreEnv(t: TestContext, names: string[]): void {
  const saved = names.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function scratch(t: TestContext, prefix: string) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const code = workingTreeReader(path.resolve(import.meta.dirname, ".."));
  const git = { head: () => "a".repeat(40), at: () => code, workingTree: () => code, assertClean() {} };
  const registry = path.join(root, "synthetic-registry.json");
  return { root, git, registry };
}

test("a Windows install warns on any host and reports an unsupported stdio source", async (t) => {
  const { root, git, registry } = scratch(t, "kherep-install-win32-");
  // A stdio source for a server only the bridge or an operator binding can carry.
  fs.writeFileSync(registry, JSON.stringify({ mcpServers: {
    "forge-knowledge": { type: "stdio", command: path.join(root, "bin", "forge-knowledge"), args: [] },
  } }), { mode: 0o600 });
  const codexHome = path.join(root, "codex-home"), configDir = path.join(root, "kherep-config");
  const osHome = path.join(root, "windows-account"), memoryConfig = path.join(root, "memory-provider.json");
  fs.mkdirSync(osHome);
  fs.writeFileSync(memoryConfig, JSON.stringify({ provider: "unconfigured" }));
  // An empty retirement manifest keeps the default stdout writer silent.
  const retiredManifest = path.join(root, "retired.txt");
  fs.writeFileSync(retiredManifest, "");
  restoreEnv(t, ["KHEREP_SEMANTIC_BACKEND", "CODEX_HOME", "KHEREP_CONFIG_DIR"]);
  process.env.KHEREP_SEMANTIC_BACKEND = "model";
  // The Codex home and the outbox come from the environment, not from options.
  process.env.CODEX_HOME = codexHome;
  process.env.KHEREP_CONFIG_DIR = configDir;
  const options: InstallOptions = {
    ...fixtureModelOptions(), modelSelectionGit: git, platform: "win32", homeDir: osHome,
    workspace: path.join(root, "workspace"), claudeRegistryFile: registry, registryFile: registry,
    claudeConfigDir: path.join(root, "empty-claude"), nodePath: process.execPath, memoryProviderConfig: memoryConfig,
    skipPluginRegistration: true, installAtlassianTools: false, resolveRegistryRuntime: () => ({}), retiredManifest,
  };
  const project = async (grant: "missing" | "present") => {
    const warnings: string[] = [];
    let probes = 0;
    // No log option: the warning takes the default stderr writer.
    const stderr = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
      warnings.push(String(chunk));
      return true;
    });
    try {
      const result = await installFromCli(options, async () => assert.fail("test attempted catalog access"), async (home) => {
        assert.equal(home, osHome);
        probes++;
        return grant;
      });
      assert.equal(probes, 1);
      return { result, warnings: warnings.filter((line) => line.startsWith("install: WARNING Codex Terra")) };
    } finally {
      stderr.mock.restore();
    }
  };

  const first = await project("missing");
  assert.equal(first.result.codexHome, codexHome);
  assert.equal(first.result.receipt.platform, "win32");
  assert.equal(first.warnings.length, 1);
  assert.match(first.warnings[0], /needs app authorization.*confluence-codex-cli\.mts consent/);
  assert.ok(first.warnings[0].endsWith("\n"));
  assert.deepEqual(first.result.receipt.mcpServers.find((entry) => entry.name === "forge-knowledge"),
    { name: "forge-knowledge", status: "configured-source-unsupported", sourceTransport: "stdio" });
  const config = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.doesNotMatch(config, /\[mcp_servers\.forge-knowledge\]/);
  assert.ok(config.includes(JSON.stringify(path.join(configDir, "control-plane", "outbox"))));
  assert.equal(JSON.parse(fs.readFileSync(path.join(codexHome, "orchestra", "memory-provider.json"), "utf8")).provider,
    "unconfigured");
  assert.deepEqual((await project("present")).warnings, []);
  assert.deepEqual(fs.readdirSync(osHome), []);
});

test("an explicit memory provider beside a provider file is refused before any write", (t) => {
  const { root, git, registry } = scratch(t, "kherep-install-ambiguous-");
  fs.writeFileSync(registry, '{"mcpServers":{}}', { mode: 0o600 });
  const codexHome = path.join(root, "codex-home"), memoryConfig = path.join(root, "memory-provider.json");
  fs.writeFileSync(memoryConfig, JSON.stringify({ provider: "unconfigured" }));
  let writes = 0;
  assert.throws(() => install({
    ...fixtureModelOptions(), modelSelectionGit: git, codexHome, workspace: path.join(root, "workspace"),
    claudeRegistryFile: registry, memoryProviderConfig: memoryConfig, memoryProvider: { provider: "unconfigured" },
    claudeConfigDir: path.join(root, "empty-claude"), controlPlaneOutbox: path.join(root, "outbox"),
    skipPluginRegistration: true, resolveRegistryRuntime: () => ({}), afterWrite: () => { writes++; },
  }), /Memory provider selection is ambiguous/);
  assert.equal(writes, 0);
  assert.equal(fs.existsSync(codexHome), false);
});

test("a capacity target changed after the receipt fails verification and rolls back", (t) => {
  const { root, git, registry } = scratch(t, "kherep-install-capacity-check-");
  fs.writeFileSync(registry, '{"mcpServers":{}}', { mode: 0o600 });
  const codexHome = path.join(root, "codex-home");
  const config = path.join(codexHome, "config.toml"), receipt = path.join(codexHome, "orchestra", "parity-receipt.json");
  let tampered: string | undefined;
  const error = (() => {
    try {
      install({
        ...fixtureModelOptions(), modelSelectionGit: git, codexHome, workspace: path.join(root, "workspace"),
        homeDir: root, claudeRegistryFile: registry, claudeConfigDir: path.join(root, "empty-claude"),
        controlPlaneOutbox: path.join(root, "outbox"), nodePath: process.execPath, skipPluginRegistration: true,
        installAtlassianTools: false, memoryProvider: { provider: "unconfigured" }, resolveRegistryRuntime: () => ({}),
        log: () => {},
        afterWrite() {
          if (tampered !== undefined || !fs.existsSync(receipt)) return;
          // Another writer lowers the depth limit between the receipt write and its check.
          tampered = fs.readFileSync(config, "utf8").replace(/^max_depth = \d+/m, "max_depth = 1");
          fs.writeFileSync(config, tampered);
        },
      });
    } catch (caught) { return caught; }
    return assert.fail("install accepted a changed capacity target");
  })();
  assert.ok(tampered !== undefined);
  assert.match(tampered, /^max_depth = 1$/m);
  assert.ok(error instanceof Error);
  assert.equal(error.message, "install-rollback-ownership-conflict: 1 target(s) changed by another writer were left in place");
  assert.ok(error.cause instanceof Error);
  assert.equal(error.cause.message, "advisor-capacity-target-verification-failed");
  assert.deepEqual(fs.readFileSync(config), Buffer.from(tampered, "utf8"));
  assert.equal(fs.existsSync(receipt), false);
});

test("the CLI parser accepts the publishing flag and rejects a value flag without a value", () => {
  assert.deepEqual(parseArgs(["--authorize-observation-publishing", "--workspace", "synthetic"]),
    { authorizeObservationPublishing: true, workspace: "synthetic" });
  assert.throws(() => parseArgs(["--codex-home"]), /^Error: Unexpected or incomplete argument: --codex-home$/);
});

test("the default workspace is Kherep under the account home", (t) => {
  restoreEnv(t, ["KHEREP_WORKSPACE"]);
  delete process.env.KHEREP_WORKSPACE;
  assert.equal(resolveWorkspace(), path.resolve(os.homedir(), "Kherep"));
});

test("the installer CLI rejects an unknown flag before it touches the Codex home", (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-install-cli-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, "codex-home");
  fs.mkdirSync(codexHome);
  const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "install.mts"), "--no-such-flag"], {
    encoding: "utf8", timeout: 30_000,
    env: { ...process.env, CODEX_HOME: codexHome, HOME: root, USERPROFILE: root },
  });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.equal(withoutTypeStrippingWarning(run.stderr), "Unexpected or incomplete argument: --no-such-flag\n");
  assert.deepEqual(fs.readdirSync(codexHome), []);
});
