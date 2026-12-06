import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { AGENTS_START, CONFIG_START, install, renderObservationHook, setMarkedBlock } from "./install.mts";
import { renderRegistryMcpServer } from "./lib/parity-config.mts";
import { InstallTransaction } from "./lib/install-transaction.mts";
import { workingTreeReader } from "./lib/model-selection-git.mts";
import { here, AGENTS_END, renderedObservationHook, fixture, occurrences, intentCommands, mcpTable } from "./install.fixture.mts";

test("uses repository-canonical plugin sources instead of host Claude versions", (t) => {
  const { root, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const registryFile = path.join(installOptions.claudeConfigDir, "plugins", "installed_plugins.json");
  fs.mkdirSync(path.dirname(registryFile), { recursive: true });
  fs.writeFileSync(registryFile, JSON.stringify({
    plugins: { "cloudflare@claude-plugins-official": [{ version: "host-decoy", installPath: root }] },
  }));
  const result = install(installOptions);
  const plugin = result.receipt.projection.plugins
    .find((entry) => entry.id === "cloudflare@claude-plugins-official");
  assert.equal(plugin?.source, "repository-canonical");
  assert.notEqual(plugin?.version, "host-decoy");
});
test("rolls combined observation and messaging targets back with bytes modes and config", async (t) => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { CLAUDE_CLIENT_GRAPH } = await import("../modules/control-plane/node/claude-mcp-client.mts");
  const { observationFiles } = await import("./lib/observation-projection.mts");
  const { OBSERVATION_SOURCES } = await import("./lib/observation-source.mts");
  const { isDeepStrictEqual } = await import("node:util");
  const repo = path.join(here, "..");
  const groups = [
    ...CLAUDE_CLIENT_GRAPH.map((relative) => ({
      source: relative === "node/stdin-reader.mts"
        ? path.join(repo, "claude", "hooks", "lib", "stdin-reader.mts")
        : path.join(repo, "modules", "control-plane", relative),
      target: path.join(codexHome, "orchestra", "control-plane", relative),
    })),
    ...observationFiles(repo).map((relative) => ({
      source: path.join(repo, "modules", "atl-jira-brokers", relative),
      target: path.join(workspace, "tools", relative),
    })),
    ...OBSERVATION_SOURCES.map((relative) => ({
      source: path.join(repo, relative),
      target: path.join(codexHome, "orchestra", "observation-source", relative),
    })),
  ];
  for (const [index, { target }] of groups.entries()) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `prior combined target ${index}\n`, { mode: index % 2 ? 0o640 : 0o600 });
  }
  const configTarget = path.join(codexHome, "config.toml");
  const priorConfig = Buffer.from('model = "keep"\n');
  fs.writeFileSync(configTarget, priorConfig, { mode: 0o640 });
  const snapshot = (): Record<string, { mode: number; bytes: Buffer }> => {
    const files: Record<string, { mode: number; bytes: Buffer }> = {};
    const backupRoot = path.join(codexHome, "backups");
    const walk = (directory: string): void => {
      for (const name of fs.readdirSync(directory).sort()) {
        const target = path.join(directory, name);
        if (target === backupRoot) continue; // Installer recovery copies are retained separately.
        const info = fs.lstatSync(target);
        assert.equal(info.isSymbolicLink(), false);
        if (info.isDirectory()) walk(target);
        else {
          assert.equal(info.isFile(), true);
          files[path.relative(root, target)] = { mode: info.mode & 0o777, bytes: fs.readFileSync(target) };
        }
      }
    };
    walk(root);
    return files;
  };
  const before = snapshot();
  let copiedTogether = false;
  assert.throws(() => install({ ...installOptions, messagingClient: true, afterWrite() {
    if (!groups.every(({ source, target }) => fs.existsSync(target)
      && fs.readFileSync(target).equals(fs.readFileSync(source)))) return;
    const config = fs.readFileSync(configTarget);
    if (config.equals(priorConfig)) return;
    assert.match(config.toString(), /\[mcp_servers\.kherep_observations\]/);
    assert.match(config.toString(), /\[mcp_servers\.kherep_messaging\]/);
    copiedTogether = true;
    throw new Error("combined rollback fixture");
  } }), /combined rollback fixture/);
  assert.equal(copiedTogether, true);
  assert.ok(isDeepStrictEqual(snapshot(), before), "all target file bytes, modes and config must be restored");
});
test("refuses duplicate tables in the written config and rolls back owned targets", (t) => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const receiptTarget = path.join(codexHome, "orchestra", "parity-receipt.json");
  const tool = path.join(workspace, "tools", "observation-stdio.mts");
  const priorConfig = Buffer.from('[fixture_preferences]\nvalue = "keep"\n');
  const priorTool = Buffer.from("prior synthetic workspace file\n");
  fs.writeFileSync(configTarget, priorConfig);
  fs.mkdirSync(path.dirname(tool), { recursive: true });
  fs.writeFileSync(tool, priorTool);
  const writeFile = InstallTransaction.prototype.writeFile;
  let injections = 0;
  t.mock.method(InstallTransaction.prototype, "writeFile", function (this: InstallTransaction,
    target: string, content: string, validateWritten?: (bytes: Buffer) => void) {
    if (target !== configTarget || !content.includes(CONFIG_START)) return writeFile.call(this, target, content, validateWritten);
    injections++;
    const duplicate = "\n[fixture_preferences]\nsecond = true\n";
    try {
      return writeFile.call(this, target, content + duplicate, validateWritten);
    } finally {
      assert.ok(fs.readFileSync(target, "utf8").endsWith(duplicate));
    }
  });
  try {
    assert.throws(() => install(installOptions), { message: "Cannot read the TOML structure safely" });
  } finally {
    assert.equal(injections, 1, "the transaction wrote the invalid synthetic config exactly once");
  }
  assert.deepEqual(fs.readFileSync(configTarget), priorConfig);
  assert.deepEqual(fs.readFileSync(tool), priorTool);
  assert.deepEqual(fs.readdirSync(workspace, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)), [tool]);
  assert.equal(fs.existsSync(receiptTarget), false);
});

for (const [problem, invalidAssignments] of [
  ["an invalid bare value", "value = unquoted_text\n"],
  ["a duplicate key", 'value = "keep"\nvalue = "second"\n'],
] as const) {
  test("refuses " + problem + " in the written config and restores prior bytes", (t) => {
    const { root, codexHome, installOptions, workspace } = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const configTarget = path.join(codexHome, "config.toml");
    const receiptTarget = path.join(codexHome, "orchestra", "parity-receipt.json");
    const tool = path.join(workspace, "tools", "observation-stdio.mts");
    const table = "[fixture_preferences]\n";
    const priorConfig = Buffer.from(table + 'value = "keep"\n');
    const priorTool = Buffer.from("// prior synthetic workspace file\r\n");
    fs.writeFileSync(configTarget, priorConfig);
    fs.mkdirSync(path.dirname(tool), { recursive: true });
    fs.writeFileSync(tool, priorTool);

    const writeFile = InstallTransaction.prototype.writeFile;
    let validations = 0;
    let validationError: unknown;
    t.mock.method(InstallTransaction.prototype, "writeFile", function (this: InstallTransaction,
      target: string, content: string, validateWritten?: (bytes: Buffer) => void) {
      if (target !== configTarget || !content.includes(CONFIG_START)) return writeFile.call(this, target, content, validateWritten);
      const malformed = content.replace(priorConfig.toString("utf8"), table + invalidAssignments);
      assert.notEqual(malformed, content, "the fixture changes the operator table in the final write");
      assert.ok(validateWritten);
      return writeFile.call(this, target, malformed, (bytes) => {
        validations++;
        assert.deepEqual(bytes, Buffer.from(malformed));
        assert.deepEqual(fs.readFileSync(configTarget), bytes);
        assert.notDeepEqual(fs.readFileSync(tool), priorTool, "the workspace file was written before validation");
        try {
          validateWritten(bytes);
        } catch (error) {
          validationError = error;
          throw error;
        }
      });
    });

    try {
      assert.throws(() => install(installOptions), (error) => error === validationError,
        "the installer must propagate rejection from the written-config validator");
    } finally {
      assert.equal(validations, 1, "the written-config validator received the malformed file exactly once");
    }
    assert.deepEqual(fs.readFileSync(configTarget), priorConfig);
    assert.deepEqual(fs.readFileSync(tool), priorTool);
    assert.equal(fs.existsSync(receiptTarget), false);
  });
}

test("preserves a foreign edit to the final config and rolls back other targets", (t) => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const receiptTarget = path.join(codexHome, "orchestra", "parity-receipt.json");
  const tool = path.join(workspace, "tools", "observation-stdio.mts");
  const priorTool = Buffer.from("prior synthetic workspace file\n");
  fs.writeFileSync(configTarget, 'model = "keep"\n');
  fs.mkdirSync(path.dirname(tool), { recursive: true });
  fs.writeFileSync(tool, priorTool);
  let foreign: Buffer | undefined;
  try {
    assert.throws(() => install({ ...installOptions, afterWrite() {
      if (foreign) return;
      const written = fs.readFileSync(configTarget);
      if (!written.includes(CONFIG_START)) return;
      assert.ok(!fs.readFileSync(tool).equals(priorTool));
      foreign = Buffer.concat([written, Buffer.from('\n[fixture_foreign]\nkeep = true\n')]);
      fs.writeFileSync(configTarget, foreign);
      assert.ok(fs.readFileSync(configTarget).equals(foreign));
    } }), { message: "install-rollback-ownership-conflict: 1 target(s) changed by another writer were left in place" });
  } finally {
    assert.ok(foreign, "the fixture changed the synthetic final config");
    assert.ok(fs.readFileSync(configTarget).equals(foreign), "rollback preserves the exact foreign bytes");
  }
  assert.deepEqual(fs.readFileSync(tool), priorTool);
  assert.deepEqual(fs.readdirSync(workspace, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)), [tool]);
  assert.equal(fs.existsSync(receiptTarget), false);
});

test("keeps distinct operator array-table instances in the written config", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const operator = "[[fixture_items]]\nname = 'first'\n[fixture_items.details]\nkeep = true\n"
    + "\n[[fixture_items]]\nname = 'second'\n[fixture_items.details]\nkeep = false\n";
  fs.writeFileSync(configTarget, operator);
  const result = install(installOptions);
  assert.ok(fs.readFileSync(configTarget, "utf8").includes(operator));
  assert.ok(fs.existsSync(result.targets.receipt));
});

test("rolls the observation hook back when reinstall fails after replacing it", (t) => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = install(installOptions);
  const target = path.join(first.targets.hookDir, "codex-observation-turn-completion.mts");
  const source = Buffer.from(renderedObservationHook(workspace));
  const prior = Buffer.from("prior managed observation hook\n");
  fs.writeFileSync(target, prior);

  assert.throws(() => install({ ...installOptions, afterWrite() {
    if (fs.existsSync(target) && fs.readFileSync(target).equals(source)) {
      throw new Error("synthetic observation rollback");
    }
  } }), /synthetic observation rollback/);
  assert.deepEqual(fs.readFileSync(target), prior);
});
test("rolls managed files back when Codex marketplace registration fails", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  fs.writeFileSync(configTarget, 'model = "keep"\n', "utf8");
  const runCodex = (args: string[]): string => {
    if (args[0] === "--version") return "codex-cli 0.144.6";
    throw new Error("marketplace fixture failure");
  };
  assert.throws(
    () => install({ ...installOptions, runCodex }),
    /marketplace fixture failure/,
  );
  assert.equal(fs.readFileSync(configTarget, "utf8"), 'model = "keep"\n');
  assert.equal(fs.existsSync(path.join(codexHome, "AGENTS.md")), false);
});
test("rolls managed files back when native plugin installation fails", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runCodex = (args: string[]): string => {
    if (args[0] === "--version") return "codex-cli 0.144.6";
    if (args.join(" ") === "plugin marketplace list --json") return '{"marketplaces":[]}';
    if (args[1] === "add") throw new Error("plugin fixture failure");
    return "ok";
  };
  assert.throws(
    () => install({ ...installOptions, runCodex }),
    /plugin fixture failure/,
  );
  assert.equal(fs.existsSync(path.join(codexHome, "config.toml")), false);
});
test("preserves an unmanaged Fixture service MCP table", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const existing = '[mcp_servers."fixture_service"] # existing\ncommand = "keep"\n';
  fs.writeFileSync(configTarget, existing, "utf8");
  const result = install(installOptions);
  const config = fs.readFileSync(configTarget, "utf8");
  assert.equal(occurrences(config, '[mcp_servers."fixture_service"]'), 1);
  assert.match(config, /command = "keep"/);
  assert.equal(result.receipt.mcpServers.find((entry) => entry.name === "fixture_service"), undefined);
});
// Any manifest server whose registry source is missing exercises this path;
// forge-knowledge took over from the retired kherep-linkedin-cli (issue #987).
test("repairs a mapped legacy HTTP table to a canonical native source", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const registry = JSON.parse(fs.readFileSync(installOptions.claudeRegistryFile, "utf8"));
  registry.mcpServers["legacy-source"] = {
    type: "http", url: "https://oauth.example.invalid/mcp",
  };
  delete registry.mcpServers["forge-knowledge"];
  fs.writeFileSync(installOptions.claudeRegistryFile, JSON.stringify(registry), { mode: 0o600 });
  const configTarget = path.join(codexHome, "config.toml");
  const bridge = path.join(codexHome, "orchestra", "registry-http-bridge.mts");
  const legacy = [
    "[mcp_servers.legacy-source]",
    `command = ${JSON.stringify(process.execPath)}`,
    `args = [${JSON.stringify(bridge)}]`,
    "startup_timeout_sec = 30.0",
    "tool_timeout_sec = 60.0",
    "",
    "[mcp_servers.legacy-source.env]",
    'LEGACY_MCP_ALLOW_INSECURE_HTTP = "1"',
    `LEGACY_MCP_REGISTRY_FILE = ${JSON.stringify(installOptions.claudeRegistryFile)}`,
    'LEGACY_MCP_SERVER_NAME = "legacy-source"',
    "",
    "[mcp_servers.legacy-source.tools.search]",
    'approval_mode = "prompt"',
  ].join("\n");
  fs.writeFileSync(configTarget, `${legacy}\n`, "utf8");
  const options = {
    ...installOptions,
    mcpCompatibility: {
      ...installOptions.mcpCompatibility,
      sourceNames: { "forge-knowledge": "legacy-source" },
      legacyServerNames: { "forge-knowledge": ["legacy-source"] },
      legacyEnvPrefixes: ["LEGACY_"],
    },
  };

  const first = install(options);
  const config = fs.readFileSync(configTarget, "utf8");
  assert.doesNotMatch(config, /\[mcp_servers\.legacy-source\]/);
  assert.match(config, /\[mcp_servers\.forge-knowledge\][\s\S]*url = "https:\/\/oauth\.example\.invalid\/mcp"/);
  assert.equal(fs.readFileSync(path.join(first.backupRoot, "config.toml"), "utf8"), `${legacy}\n`);
  assert.deepEqual(
    first.receipt.mcpServers.find((entry) => entry.name === "forge-knowledge"),
    { name: "forge-knowledge", status: "repaired-preserved-existing" },
  );
  const { mcpCompatibility: _compatibility, ...normalInstall } = options;
  const second = install(normalInstall);
  assert.equal(fs.readFileSync(configTarget, "utf8"), config);
  assert.deepEqual(
    second.receipt.mcpServers.find((entry) => entry.name === "forge-knowledge"),
    { name: "forge-knowledge", status: "preserved-existing" },
  );
});

test("normal reinstall preserves a source-mapped static bearer bridge", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const registry = JSON.parse(fs.readFileSync(installOptions.claudeRegistryFile, "utf8"));
  registry.mcpServers["legacy-static"] = registry.mcpServers["forge-knowledge"];
  delete registry.mcpServers["forge-knowledge"];
  fs.writeFileSync(installOptions.claudeRegistryFile, JSON.stringify(registry), { mode: 0o600 });
  const firstOptions = {
    ...installOptions,
    mcpCompatibility: {
      ...installOptions.mcpCompatibility,
      sourceNames: { "forge-knowledge": "legacy-static" },
    },
  };

  install(firstOptions);
  const before = mcpTable(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"), "forge-knowledge");
  const { mcpCompatibility: _compatibility, ...normalInstall } = firstOptions;
  const repeated = install(normalInstall);
  const after = mcpTable(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"), "forge-knowledge");

  assert.equal(after, before);
  assert.deepEqual(
    repeated.receipt.mcpServers.find((entry) => entry.name === "forge-knowledge"),
    { name: "forge-knowledge", status: "preserved-existing" },
  );
});

test("migrates the native env-subtable n8n wrapper and preserves it on normal reinstall", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bridge = path.join(codexHome, "orchestra", "registry-http-bridge.mts");
  const configTarget = path.join(codexHome, "config.toml");
  const legacy = [
    "[mcp_servers.n8n]",
    `command = ${JSON.stringify(process.execPath)}`,
    `args = [${JSON.stringify(bridge)}]`,
    "startup_timeout_sec = 30.0",
    "tool_timeout_sec = 60.0",
    "",
    "[mcp_servers.n8n.env]",
    'LEGACY_MCP_ALLOW_INSECURE_HTTP = "1"',
    `LEGACY_MCP_REGISTRY_FILE = ${JSON.stringify(installOptions.claudeRegistryFile)}`,
    'LEGACY_MCP_SERVER_NAME = "n8n"',
    "",
  ].join("\n");
  fs.writeFileSync(configTarget, legacy, "utf8");
  const configured = installOptions.mcpCompatibility.operatorBindings.n8n;
  const { caFile: _caFile, ...binding } = configured;
  const firstOptions = {
    ...installOptions,
    mcpCompatibility: {
      legacyEnvPrefixes: ["LEGACY_"],
      operatorBindings: { n8n: { ...binding, tlsMode: "legacy-disabled" as const } },
    },
  };

  const first = install(firstOptions);
  const config = fs.readFileSync(configTarget, "utf8");
  const n8n = mcpTable(config, "n8n");
  assert.doesNotMatch(config, /LEGACY_MCP_|\[mcp_servers\.n8n\.env\]/);
  assert.doesNotMatch(n8n, /KHEREP_MCP_REGISTRY_FILE/);
  assert.ok(n8n.includes(`args = [${JSON.stringify(first.targets.registryRuntime)}]`));
  assert.match(n8n, /KHEREP_MCP_AUTH_FILE/);
  assert.match(n8n, /NODE_TLS_REJECT_UNAUTHORIZED = "0"/);
  assert.doesNotMatch(n8n, /^enabled\s*=/m);
  assert.doesNotMatch(n8n, /^required\s*=/m);

  const { mcpCompatibility: _compatibility, ...normalInstall } = firstOptions;
  const repeated = install(normalInstall);
  assert.equal(fs.readFileSync(configTarget, "utf8"), config);
  assert.deepEqual(
    repeated.receipt.mcpServers.find((entry) => entry.name === "n8n"),
    { name: "n8n", status: "preserved-existing" },
  );
});

test("canonicalizes an owned disabled bearer wrapper without reactivating it", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const disabled = renderRegistryMcpServer("forge-knowledge", "forge-knowledge", "LEGACY_", {
    mcpServers: [], node: process.execPath,
    registry: installOptions.claudeRegistryFile,
    registryBridge: path.join(codexHome, "orchestra", "registry-http-bridge.mts"),
  }).replace("enabled = true", "enabled = false");
  fs.writeFileSync(configTarget, `${disabled}\n\n[mcp_servers.forge-knowledge.tools.list]\napproval_mode = "prompt"\n`, "utf8");

  const result = install({
    ...installOptions,
    mcpCompatibility: {
      ...installOptions.mcpCompatibility,
      legacyEnvPrefixes: ["LEGACY_"],
    },
  });
  const config = fs.readFileSync(configTarget, "utf8");
  assert.equal((config.match(/\[mcp_servers\.forge-knowledge\]/g) || []).length, 1);
  assert.match(config, /\[mcp_servers\.forge-knowledge\]\nenabled = false/);
  assert.match(config, /KHEREP_MCP_SERVER_NAME = "forge-knowledge"/);
  assert.doesNotMatch(config, /LEGACY_MCP_/);
  assert.match(config, /\[mcp_servers\.forge-knowledge\.tools\.list\]\napproval_mode = "prompt"/);
  assert.deepEqual(
    result.receipt.mcpServers.find((entry) => entry.name === "forge-knowledge"),
    { name: "forge-knowledge", status: "repaired-preserved-existing" },
  );
});
test("preserves an unbound known adapter and reports the required repair", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bridge = path.join(codexHome, "orchestra", "registry-http-bridge.mts");
  const registry = JSON.parse(fs.readFileSync(installOptions.claudeRegistryFile, "utf8"));
  registry.mcpServers.n8n = {
    command: process.execPath,
    args: [bridge],
    env: {
      LEGACY_MCP_REGISTRY_FILE: installOptions.claudeRegistryFile,
      LEGACY_MCP_SERVER_NAME: "n8n",
      LEGACY_MCP_ALLOW_INSECURE_HTTP: "1",
    },
  };
  fs.writeFileSync(installOptions.claudeRegistryFile, JSON.stringify(registry), { mode: 0o600 });
  const existing = renderRegistryMcpServer("n8n", "n8n", "LEGACY_", {
    mcpServers: [], node: process.execPath,
    registry: installOptions.claudeRegistryFile,
    registryBridge: bridge,
  }).replace("enabled = true", "enabled = false");
  fs.writeFileSync(path.join(codexHome, "config.toml"), `${existing}\n`, "utf8");

  const result = install({
    ...installOptions,
    mcpCompatibility: { legacyEnvPrefixes: ["LEGACY_"] },
  });
  const config = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");

  assert.match(config, /\[mcp_servers\.n8n\]\nenabled = false/);
  assert.match(config, /KHEREP_MCP_SERVER_NAME = "n8n"/);
  assert.deepEqual(
    result.receipt.mcpServers.find((entry) => entry.name === "n8n"),
    {
      name: "n8n",
      status: "configured-source-repair-required",
      sourceTransport: "stdio",
      reason: "legacy-registry-adapter",
      localConfigStatus: "repaired-preserved-existing",
    },
  );
  assert.equal(
    result.receipt.mcpServers.find((entry) => entry.name === "forge-knowledge")?.status,
    "configured",
  );
});
test("migrates an exact legacy Codebase Memory wrapper to direct stdio", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const legacy = renderRegistryMcpServer(
    "codebase-memory-mcp", "codebase-memory-mcp", "KHEREP_", {
      mcpServers: [],
      node: process.execPath,
      registry: installOptions.claudeRegistryFile,
      registryBridge: path.join(codexHome, "orchestra", "registry-http-bridge.mts"),
    },
  );
  fs.writeFileSync(configTarget, `${legacy}\n`, "utf8");

  const result = install(installOptions);
  const config = fs.readFileSync(configTarget, "utf8");
  const codebaseMemory = mcpTable(config, "codebase-memory-mcp");

  assert.equal(occurrences(config, "[mcp_servers.codebase-memory-mcp]"), 1);
  assert.match(codebaseMemory, /args = \[\]/);
  assert.doesNotMatch(codebaseMemory, /KHEREP_MCP_|registry-http-bridge\.js/);
  assert.equal(fs.readFileSync(path.join(result.backupRoot, "config.toml"), "utf8"), `${legacy}\n`);
  assert.deepEqual(
    result.receipt.mcpServers.find((entry) => entry.name === "codebase-memory-mcp"),
    { name: "codebase-memory-mcp", status: "repaired-preserved-existing" },
  );
});
test("migrates the exact pre-TypeScript registry wrapper before retiring its JavaScript bridge", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const legacy = renderRegistryMcpServer(
    "codebase-memory-mcp", "codebase-memory-mcp", "KHEREP_", {
      mcpServers: [],
      node: process.execPath,
      registry: installOptions.claudeRegistryFile,
      registryBridge: path.join(codexHome, "orchestra", "registry-http-bridge.js"),
    },
  );
  fs.writeFileSync(configTarget, `${legacy}\n`, "utf8");

  const result = install(installOptions);
  const config = fs.readFileSync(configTarget, "utf8");
  const codebaseMemory = mcpTable(config, "codebase-memory-mcp");

  assert.equal(occurrences(config, "[mcp_servers.codebase-memory-mcp]"), 1);
  assert.match(codebaseMemory, /args = \[\]/);
  assert.doesNotMatch(codebaseMemory, /registry-http-bridge\.js/);
  assert.equal(fs.existsSync(path.join(codexHome, "orchestra", "registry-http-bridge.js")), false);
  assert.deepEqual(
    result.receipt.mcpServers.find((entry) => entry.name === "codebase-memory-mcp"),
    { name: "codebase-memory-mcp", status: "repaired-preserved-existing" },
  );
});
test("preserves a customized unmanaged Codebase Memory table", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const existing = [
    '[mcp_servers."codebase-memory-mcp"] # personal',
    'command = "custom-cbm"',
    'args = ["keep"]',
    "",
  ].join("\n");
  fs.writeFileSync(configTarget, existing, "utf8");

  const result = install(installOptions);
  const config = fs.readFileSync(configTarget, "utf8");

  assert.equal(occurrences(config, '[mcp_servers."codebase-memory-mcp"]'), 1);
  assert.match(config, /command = "custom-cbm"/);
  assert.match(config, /args = \["keep"\]/);
  assert.deepEqual(
    result.receipt.mcpServers.find((entry) => entry.name === "codebase-memory-mcp"),
    { name: "codebase-memory-mcp", status: "preserved-existing" },
  );
});
test("rejects incomplete managed blocks", () => {
  assert.throws(
    () => setMarkedBlock(`${AGENTS_START}\npartial`, AGENTS_START, AGENTS_END, "body"),
    /incomplete managed block/,
  );
  assert.throws(
    () => setMarkedBlock(`${AGENTS_END}\n${AGENTS_START}`, AGENTS_START, AGENTS_END, "body"),
    /ambiguous managed block/,
  );
  assert.throws(
    () => setMarkedBlock(`${AGENTS_START}\na\n${AGENTS_START}\nb\n${AGENTS_END}`, AGENTS_START, AGENTS_END, "body"),
    /ambiguous managed block/,
  );
});

// OP-1122 and OP-1123 renamed projection files from .js to .mts. A stale copy
// under the old name must not survive an install; the backup keeps it. The
// workspace brokers OP-1124 renamed from .mjs are retired through retired.txt
// instead, see the #44 tests below.
test("removes projection files that the TypeScript migration renamed", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stale = [
    path.join(codexHome, "hooks", "kherep-maestro", "codex-cbm-reminder.js"),
    path.join(codexHome, "hooks", "kherep-maestro", "codex-observation-turn-completion.js"),
    path.join(codexHome, "orchestra", "registry-http-bridge.js"),
    path.join(codexHome, "kherep", "local-inference", "runner.js"),
  ];
  for (const file of stale) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "stale\n", "utf8");
  }
  const result = install(installOptions);
  for (const file of stale) {
    assert.equal(fs.existsSync(file), false, file);
    assert.ok(fs.existsSync(path.join(result.backupRoot, path.relative(codexHome, file))), file);
  }
});

// Issue #897. The kherep-twg wrapper is retired in favour of the vendor TWG
// skills. An upgrade removes the projected skill (by the prior receipt) and the
// runtime copy (RETIRED_TARGETS), both with their exact bytes in the backup and
// without a _deprecated/ park, which Codex would read as a personal skill. The
// vendor's own skills, a personal skills/twg and ~/.agents/skills, stay intact.
test("an upgrade removes the retired kherep-twg wrapper with backups and leaves vendor TWG skills alone", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = install(installOptions);
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  };
  write(path.join(codexHome, "kherep", "twg", "cli.mts"), "old wrapper cli\n");
  write(path.join(codexHome, "skills", "kherep-twg", "SKILL.md"), "old wrapper skill\n");
  const priorReceipt = JSON.parse(fs.readFileSync(first.targets.receipt, "utf8"));
  priorReceipt.projection.skills.push({ name: "kherep-twg", source: "kherep", status: "projected" });
  fs.writeFileSync(first.targets.receipt, `${JSON.stringify(priorReceipt, null, 2)}\n`);
  const vendor = [
    path.join(codexHome, "skills", "twg", "SKILL.md"),
    path.join(path.dirname(codexHome), ".agents", "skills", "twg", "SKILL.md"),
    path.join(path.dirname(codexHome), ".agents", "skills", "twg-jira", "SKILL.md"),
  ];
  for (const file of vendor) write(file, `vendor ${path.basename(path.dirname(file))}\n`);
  const before = vendor.map((file) => fs.readFileSync(file));

  const second = install(installOptions);
  assert.equal(fs.existsSync(path.join(codexHome, "kherep", "twg")), false);
  assert.equal(fs.existsSync(path.join(codexHome, "skills", "kherep-twg")), false);
  assert.equal(fs.readFileSync(path.join(second.backupRoot, "kherep", "twg", "cli.mts"), "utf8"), "old wrapper cli\n");
  assert.equal(fs.readFileSync(path.join(second.backupRoot, "skills", "kherep-twg", "SKILL.md"), "utf8"), "old wrapper skill\n");
  assert.deepEqual(second.receipt.projection.removed?.skills, ["kherep-twg"]);
  assert.equal(fs.existsSync(path.join(codexHome, "skills", "_deprecated")), false);
  assert.equal(fs.existsSync(path.join(codexHome, "kherep", "_deprecated")), false);
  vendor.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), before[index], file));
  assert.equal(second.receipt.projection.skills.some((entry) => entry.name === "kherep-twg"), false);
});

// Issue #1010. ai-plugins is no longer bundled: an upgrade removes the skill an
// older install projected from it, by the prior receipt and with a backup.
test("an upgrade removes the projected ai-plugins skill with a backup", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = install(installOptions);
  const skill = path.join(codexHome, "skills", "endor-setup");
  assert.equal(fs.existsSync(skill), false);
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "old projected skill\n");
  const priorReceipt = JSON.parse(fs.readFileSync(first.targets.receipt, "utf8"));
  priorReceipt.projection.skills.push({ name: "endor-setup", source: "ai-plugins@claude-plugins-official", status: "projected" });
  fs.writeFileSync(first.targets.receipt, `${JSON.stringify(priorReceipt, null, 2)}\n`);

  const second = install(installOptions);
  assert.equal(fs.existsSync(skill), false);
  assert.equal(fs.readFileSync(path.join(second.backupRoot, "skills", "endor-setup", "SKILL.md"), "utf8"), "old projected skill\n");
  assert.deepEqual(second.receipt.projection.removed?.skills, ["endor-setup"]);
  assert.equal(second.receipt.projection.plugins.some((entry) => entry.id === "ai-plugins@claude-plugins-official"), false);
});

// #44. The Codex installer retires workspace files through the same declaration
// and the same gate as install.sh: bootstrap/manifest/retired.txt, project/
// entries only, parked into a _deprecated/ sibling with a backup, never deleted.
// No version the installer placed is available to a test, so the real manifest
// is copied with one fixture digest appended to the real atl-jira.mjs entry; all
// other entries and hashes stay as shipped.
const RETIRED_MANIFEST = path.join(here, "..", "bootstrap", "manifest", "retired.txt");
const lfSha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

function retiredManifestWith(root: string, entry: string, digest: string): string {
  const real = fs.readFileSync(RETIRED_MANIFEST, "utf8");
  const line = real.split(/\r?\n/).find((candidate) => candidate.startsWith(`${entry} sha256:`));
  assert.ok(line, `${entry} is declared with hashes in retired.txt`);
  const manifest = path.join(root, "retired.txt");
  fs.writeFileSync(manifest, real.replace(line, `${line},${digest}`));
  return manifest;
}

test("retires a declared workspace file into _deprecated without the Jira tooling", (t) => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tools = path.join(workspace, "tools");
  fs.mkdirSync(tools, { recursive: true });
  fs.writeFileSync(path.join(tools, "atl-jira.mjs"), "placed broker\r\n");
  fs.writeFileSync(path.join(tools, "jira-adf.mjs"), "operator edit\n");
  fs.writeFileSync(path.join(tools, "jira-config.mjs"), "no longer declared\n");
  const claudeHook = path.join(installOptions.claudeConfigDir, "hooks", "em-dash-watch.js");
  const codexHook = path.join(codexHome, "hooks", "em-dash-watch.js");
  for (const file of [claudeHook, codexHook]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "claude-home entry\n");
  }
  const lines: string[] = [];
  const result = install({
    ...installOptions, installAtlassianTools: false, log: (line) => lines.push(line),
    retiredManifest: retiredManifestWith(root, "project/tools/atl-jira.mjs", lfSha256("placed broker\n")),
  });

  const parked = path.join(tools, "_deprecated", "atl-jira.mjs");
  assert.equal(fs.existsSync(path.join(tools, "atl-jira.mjs")), false);
  assert.equal(fs.readFileSync(parked, "utf8"), "placed broker\r\n");
  assert.equal(fs.readFileSync(path.join(result.backupRoot, "workspace", "tools", "atl-jira.mjs"), "utf8"), "placed broker\r\n");
  assert.ok(lines.includes(`retire: project/tools/atl-jira.mjs -> ${parked}`));
  assert.deepEqual(lines.filter((line) => line.startsWith("retire: KEEP")),
    ["retire: KEEP project/tools/jira-adf.mjs (content not placed by the installer)"]);
  assert.equal(fs.readFileSync(path.join(tools, "jira-adf.mjs"), "utf8"), "operator edit\n");
  assert.equal(fs.existsSync(path.join(result.backupRoot, "workspace", "tools", "jira-adf.mjs")), false);
  assert.equal(fs.readFileSync(path.join(tools, "jira-config.mjs"), "utf8"), "no longer declared\n");
  assert.ok(lines.includes(`retire: SKIP project/tools/jira-links.mjs (nothing at ${path.join(tools, "jira-links.mjs")})`));
  for (const file of [claudeHook, codexHook]) assert.equal(fs.readFileSync(file, "utf8"), "claude-home entry\n");
  assert.equal(lines.some((line) => line.includes("hooks/em-dash-watch.js")), false);
});


test("full install retires the previous Codex transport and keeps operator-edited files", (t) => {
  const base = "9db06bb4e5da766a598bd8defda994c47f55301b";
  const repo = path.join(here, "..");
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args]);
  if (git("cat-file", "-e", base + "^{commit}").status !== 0) {
    t.skip("no predecessor history");
    return;
  }
  const { root, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(workspace, "tools");
  fs.mkdirSync(directory, { recursive: true });
  const oldFiles = ["auth", "http", "macos-native", "macos-pipe", "macos", "metadata", "platform", "responses", "windows"]
    .map(part => "confluence-luna-" + part + ".mts");
  const edited = "confluence-luna-http.mts";
  const oldCli = path.join(directory, "confluence-luna-cli.mts");
  const sourceDir = path.join(repo, "modules", "atl-jira-brokers");
  const oldBytes = new Map<string, Buffer>();
  for (const name of oldFiles) {
    const loaded = git("show", base + ":modules/atl-jira-brokers/" + name);
    assert.equal(loaded.status, 0);
    const bytes = name === edited ? Buffer.from("synthetic operator edit\n") : loaded.stdout;
    oldBytes.set(name, bytes);
    fs.writeFileSync(path.join(directory, name), bytes);
  }
  fs.writeFileSync(oldCli, "synthetic source-only CLI copy\n");
  const logs: string[] = [];
  const modelSource = workingTreeReader(repo);
  const modelSelectionGit = { head: () => base, at: () => modelSource, workingTree: () => modelSource, assertClean() {} };
  const { backupRoot } = install({ ...installOptions, modelSelectionGit, log: line => logs.push(line) });
  for (const [name, bytes] of oldBytes) {
    if (name === edited) {
      assert.deepEqual(fs.readFileSync(path.join(directory, name)), bytes);
      assert.ok(logs.some(line => line.startsWith("retire: KEEP project/tools/" + name)));
      assert.equal(fs.existsSync(path.join(directory, "_deprecated", name)), false);
    } else {
      assert.equal(fs.existsSync(path.join(directory, name)), false);
      assert.deepEqual(fs.readFileSync(path.join(directory, "_deprecated", name)), bytes);
      assert.deepEqual(fs.readFileSync(path.join(backupRoot, "workspace", "tools", name)), bytes);
    }
    const current = name.replace("confluence-luna-", "confluence-codex-");
    assert.deepEqual(fs.readFileSync(path.join(directory, current)), fs.readFileSync(path.join(sourceDir, current)));
  }
  assert.equal(fs.readFileSync(oldCli, "utf8"), "synthetic source-only CLI copy\n");
  assert.equal(fs.existsSync(path.join(directory, "confluence-codex-cli.mts")), false);
});

test("refuses a workspace entry without hashes before anything moves", (t) => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const known = path.join(workspace, "tools", "atl-jira.mjs");
  fs.mkdirSync(path.dirname(known), { recursive: true });
  fs.writeFileSync(known, "placed broker\n");
  const manifest = path.join(root, "retired.txt");
  fs.writeFileSync(manifest, `project/tools/atl-jira.mjs sha256:${lfSha256("placed broker\n")}\nproject/tools/unhashed.mjs\n`);
  assert.throws(() => install({ ...installOptions, retiredManifest: manifest }),
    /retirement manifest entry project\/tools\/unhashed\.mjs needs 'sha256:/);
  assert.equal(fs.readFileSync(known, "utf8"), "placed broker\n");
  assert.equal(fs.existsSync(path.join(workspace, "tools", "_deprecated")), false);
  assert.deepEqual(fs.readdirSync(codexHome), []);
});

test("rollback puts a parked workspace file back at its path", (t) => {
  const { root, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const live = path.join(workspace, "tools", "atl-jira.mjs");
  const parked = path.join(workspace, "tools", "_deprecated", "atl-jira.mjs");
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.writeFileSync(live, "placed broker\n");
  assert.throws(() => install({
    ...installOptions,
    retiredManifest: retiredManifestWith(root, "project/tools/atl-jira.mjs", lfSha256("placed broker\n")),
    afterWrite: () => { if (fs.existsSync(parked)) throw new Error("fixture failure after park"); },
  }), /fixture failure after park/);
  assert.equal(fs.readFileSync(live, "utf8"), "placed broker\n");
  // As in install.sh, the parked copy stays: removing it would be a delete.
  assert.equal(fs.readFileSync(parked, "utf8"), "placed broker\n");
});

test("Mac install keeps observation hooks unconfigured and acceptance active", (t) => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = install({ ...installOptions, platform: "darwin" });
  const target = path.join(codexHome, "hooks", "kherep-maestro", "codex-observation-stop.mts");
  assert.ok(fs.existsSync(target));
  assert.equal(fs.readFileSync(target, "utf8"),
    renderObservationHook(fs.readFileSync(path.join(here, "hooks", "observation-stop.mts"), "utf8"), workspace));
  const executed = spawnSync(process.execPath, [target], {
    input: JSON.stringify({ turn_id: "synthetic", stop_hook_active: false, cwd: "/synthetic" }),
    encoding: "utf8", env: { ...process.env, KHEREP_WORKSPACE: "/synthetic" },
  });
  assert.equal(executed.status, 0, executed.stderr);
  assert.equal(JSON.parse(executed.stdout).decision, "block");
  const acceptanceTarget = path.join(codexHome, "hooks", "kherep-maestro", "codex-acceptance-gate.mts");
  const gate = spawnSync(process.execPath, [acceptanceTarget], {
    input: JSON.stringify({ last_assistant_message: "Work done.", cwd: "/synthetic" }),
    encoding: "utf8", env: { ...process.env, KHEREP_WORKSPACE: "/synthetic" },
  });
  assert.equal(gate.status, 0, gate.stderr);
  assert.equal(JSON.parse(gate.stdout).continue, false);
  const config = fs.readFileSync(result.targets.config, "utf8");
  assert.doesNotMatch(config, /codex-observation-(?:stop|turn-completion)\.mts/);
  assert.match(config, /codex-acceptance-gate\.mts/);
  assert.equal(fs.readFileSync(install({ ...installOptions, platform: "darwin" }).targets.config, "utf8"), config);
});

test("installs the disabled-by-default messaging client with its public dependency graph", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const normal = install(installOptions);
  const normalConfig = fs.readFileSync(normal.targets.config, "utf8");
  assert.doesNotMatch(normalConfig, /kherep_messaging|mcp-intent-hook|mcp-stdio-bridge/);
  assert.equal(fs.existsSync(path.join(codexHome, "orchestra", "control-plane")), false);

  const enabled = install({ ...installOptions, messagingClient: true });
  const config = fs.readFileSync(enabled.targets.config, "utf8");
  const clientRoot = path.join(codexHome, "orchestra", "control-plane");
  const matcher = "^mcp__kherep_messaging__(sessions|send|inbox|reply|status|assign_self)$";
  assert.match(config, new RegExp(`matcher = ${JSON.stringify(matcher).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(config, /\[mcp_servers\.kherep_messaging\]/);
  assert.match(config, new RegExp(JSON.stringify(path.join(clientRoot, "node", "mcp-stdio-bridge.mts"))
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const clientTable = mcpTable(config, "kherep_messaging");
  const clientHook = config.split(`matcher = ${JSON.stringify(matcher)}`)[1]!.split("[[hooks.")[0]!;
  assert.doesNotMatch(`${clientTable}\n${clientHook}`, /Authorization|Bearer|token|approval_mode/i);
  // Issue #538: the intent entry runs through the adapter in pre-intent; the direct form is gone.
  const { adapted: adaptedIntent, direct: directIntent } = intentCommands(codexHome, installOptions.controlPlaneOutbox);
  assert.equal(occurrences(config, `command = ${JSON.stringify(adaptedIntent)}\n`
    + `commandWindows = ${JSON.stringify(`& ${adaptedIntent}`)}\ntimeout = 15\n`), 1);
  assert.equal(occurrences(config, `command = ${JSON.stringify(directIntent)}`), 0);
  for (const relative of [
    "protocol.mts", "protocol-mcp.mts", "protocol-messages.mts", "protocol-session-identity.mts", "protocol-message-binding.mts", "protocol-task-control.mts", "protocol-tasks.mts",
    "node/config.mts", "node/inbox.mts", "node/inbox-storage.mts", "node/inbox-selected-read.mts", "node/inbox-record-lock.mts", "node/mcp-local.mts", "node/mcp-credential-file.mts",
    "node/session-publication.mts", "node/guarded-replies.mts", "node/message-owner.mts",
    "node/policy.mts", "node/session-policy.mts",
    "node/mcp-intent-hook.mts", "node/mcp-stdio-bridge.mts",
  ]) assert.ok(fs.statSync(path.join(clientRoot, relative)).isFile(), relative);
  for (const relative of ["node/inbox-storage.mts", "node/inbox-selected-read.mts"]) {
    assert.deepEqual(fs.readFileSync(path.join(clientRoot, relative)),
      fs.readFileSync(path.join(here, "../modules/control-plane", relative)), relative);
  }
  assert.deepEqual(fs.readFileSync(path.join(clientRoot, "protocol-session-identity.mts")),
    fs.readFileSync(path.join(here, "../modules/control-plane/protocol-session-identity.mts")));
  const configRoot = path.dirname(path.dirname(installOptions.controlPlaneOutbox));
  fs.mkdirSync(path.join(configRoot, "control-plane"), { recursive: true });
  fs.writeFileSync(path.join(configRoot, "control-plane", "policy.json"),
    JSON.stringify({ version: 1, allowedCommands: [], remoteMcp: { enabled: true } }));
  const hook = spawnSync(process.execPath, [path.join(clientRoot, "node", "mcp-intent-hook.mts"),
    "--config-root", configRoot], {
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "mcp__kherep_messaging__sessions",
      tool_input: {} }), encoding: "utf8",
    env: { ...process.env, KHEREP_CONFIG_DIR: path.join(root, "wrong ambient root") },
  });
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(JSON.parse(hook.stdout).hookSpecificOutput.permissionDecisionReason, "remote_mcp_missing_native_identity");
  assert.equal(fs.readFileSync(install({ ...installOptions, messagingClient: true }).targets.config, "utf8"), config);
  const disabledAgain = install(installOptions);
  assert.doesNotMatch(fs.readFileSync(disabledAgain.targets.config, "utf8"), /kherep_messaging|mcp-intent-hook/);
  assert.deepEqual(disabledAgain.receipt.messagingClient, { status: "disabled" });
});

// Issue #72. The outbox is a writable root of the workspace-write sandbox, in
// exactly one sandbox_workspace_write table: the managed block's, or the
// operator's when there is one.
test("makes the Control Plane outbox a sandbox writable root without ever writing a second table", (t) => {
  const { root, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outbox = installOptions.controlPlaneOutbox;
  const table = `[sandbox_workspace_write]\nwritable_roots = [${JSON.stringify(outbox)}]`;
  const headers = (text: string): number => text.match(/^\s*\[\s*sandbox_workspace_write\s*\]/gm)?.length ?? 0;
  const read = (file: string): string => fs.readFileSync(file, "utf8");

  const first = install(installOptions);
  const managed = read(first.targets.config);
  const block = managed.slice(managed.indexOf(CONFIG_START));
  assert.ok(block.includes(`# Managed Kherep Codex Maestro parity projection.\n\n${table}\n\n[[hooks.`));
  assert.equal(headers(managed), 1);
  assert.doesNotMatch(managed, /control-plane[\\/]+"|policy\.json|node-ed25519/, "only the outbox, never the node directory");
  // A Kherep permission profile showed up in the Codex app's approval menu and
  // was reverted on 2026-09-27; the intercom works without one.
  assert.doesNotMatch(managed, /^\s*\[\s*permissions[.\]]|^\s*default_permissions\s*=/m, "never a permission profile");
  assert.deepEqual(first.receipt.controlPlaneOutbox, { status: "managed" });
  assert.equal(read(install(installOptions).targets.config), managed, "a reinstall is idempotent");

  // A block from an install with another config directory is still recognised.
  const moved = managed.replace(JSON.stringify(outbox), JSON.stringify(path.join(root, "old", "outbox")));
  fs.writeFileSync(first.targets.config, moved);
  assert.equal(read(install(installOptions).targets.config), managed);

  // The operator adds a table of their own (Codex now refuses the file): the
  // block drops its table and the outbox joins the operator's list.
  const operator = `[sandbox_workspace_write]\nwritable_roots = ["/operator/cache"]\nnetwork_access = false\n\n`;
  const firstTable = managed.search(/^\[/m);
  fs.writeFileSync(first.targets.config, managed.slice(0, firstTable) + operator + managed.slice(firstTable));
  const merged = install(installOptions);
  const config = read(merged.targets.config);
  assert.equal(headers(config), 1);
  // Issue #737: no root effort line is filled in, so the operator table may open the file.
  assert.ok(`\n${config}`.includes(`\n[sandbox_workspace_write]\nwritable_roots = ["/operator/cache", ${JSON.stringify(outbox)}]\n`
    + "network_access = false\n\n"));
  assert.ok(!config.includes(table));
  assert.deepEqual(merged.receipt.controlPlaneOutbox, { status: "operator-merged" });
  const again = install(installOptions);
  assert.equal(read(again.targets.config), config);
  assert.deepEqual(again.receipt.controlPlaneOutbox, { status: "operator-present" });

  // Operator config the installer cannot merge into stays byte-identical.
  const inline = `sandbox_workspace_write = { network_access = true }\n${managed.replace(`${table}\n\n`, "")}`;
  fs.writeFileSync(first.targets.config, inline);
  const skipped = install(installOptions);
  assert.equal(read(skipped.targets.config), inline);
  assert.equal(headers(inline), 0);
  assert.deepEqual(skipped.receipt.controlPlaneOutbox, { status: "skipped-inline-table" });
});


test("GitHub broker projection stages both actual entrypoints without activation and restores prior bytes", async (t) => {
  const { root, workspace, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  install(installOptions);
  const directory = path.join(workspace, "tools", "github-broker");
  const before = fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name), "utf8")]);
  for (const runtime of ["claude", "codex"]) {
    const staged = await import(pathToFileURL(path.join(directory, `github-${runtime}.mts`)).href);
    assert.equal(typeof staged.run, "function");
  }
  const entrypoint = path.join(directory, "github-claude.mts");
  fs.writeFileSync(entrypoint, "prior synthetic entrypoint");
  const prior = fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name), "utf8")]);
  assert.throws(() => install({ ...installOptions, afterWrite: () => {
    if (fs.readFileSync(entrypoint, "utf8") !== "prior synthetic entrypoint") throw new Error("synthetic rollback");
  } }), /synthetic rollback/);
  assert.deepEqual(fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name), "utf8")]), prior);
  install(installOptions);
  assert.deepEqual(fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name), "utf8")]), before);
});
