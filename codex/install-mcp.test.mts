import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { AGENTS_START, CONFIG_START, ATLASSIAN_MCP_SERVER, LOCAL_PLUGIN_ID, USER_START, install } from "./install.mts";
import { prepareManagedConfig } from "./lib/config-preservation.mts";
import type { Capabilities } from "./lib/contracts.mts";
import { OPTIONS as BLOCK_OPTIONS, REFUSAL } from "./lib/managed-block-split.fixture.mts";
import {
  withoutTypeStrippingWarning, here, FIXTURE_AUTHORIZATION, CONFIG_END, renderedObservationHook, fixture, occurrences,
  splitByTrust, renderedHookGroup, mcpTable,
} from "./install.fixture.mts";

test("installs the Mac-compatible projection without replacing user state", async (t) => {
  const {
    root, codexCalls, codexHome, installOptions, workspace,
  } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentsTarget = path.join(codexHome, "AGENTS.md");
  const configTarget = path.join(codexHome, "config.toml");
  fs.writeFileSync(agentsTarget, "# Personal guidance\n", "utf8");
  fs.writeFileSync(
    configTarget,
    'model = "fixture"\n\n[features]\nhooks = false\n\n[mcp_servers.keep]\ncommand = "keep"\n\n[mcp_servers.context7]\ncommand = "personal-context7"\n\n[mcp_servers.atlassian]\ncommand = "legacy"\n',
    "utf8",
  );
  fs.mkdirSync(path.join(codexHome, "skills", "kickoff"), { recursive: true });
  fs.writeFileSync(path.join(codexHome, "skills", "kickoff", "SKILL.md"), "personal kickoff\n");
  fs.mkdirSync(path.join(codexHome, "agents"), { recursive: true });
  fs.writeFileSync(path.join(codexHome, "agents", "win-agent.toml"), 'name = "personal"\n');
  const result = install({ ...installOptions, platform: "darwin" });
  const agents = fs.readFileSync(agentsTarget, "utf8");
  const config = fs.readFileSync(configTarget, "utf8");
  assert.match(agents, /# Personal guidance/);
  assert.equal(occurrences(agents, AGENTS_START), 1);
  assert.equal(occurrences(agents, USER_START), 1);
  assert.match(agents, /If a required private processing path is unavailable, report the blocker without exposing the input/);
  assert.doesNotMatch(config, /^model_reasoning_effort =/m, "issue #737: an absent root effort stays absent");
  assert.match(config, /^hooks = true$/m);
  assert.match(config, /\[mcp_servers\.keep\]/);
  assert.equal(occurrences(config, "[mcp_servers.context7]"), 1);
  assert.match(config, /command = "personal-context7"/);
  assert.doesNotMatch(config, /\[mcp_servers\.fixture_service\]/);
  assert.match(config, /\[mcp_servers\.forge-knowledge\]/);
  const codebaseMemory = mcpTable(config, "codebase-memory-mcp");
  assert.ok(codebaseMemory.includes(`command = ${JSON.stringify(path.join(root, "bin", "codebase-memory-mcp"))}`));
  assert.match(codebaseMemory, /args = \[\]/);
  assert.doesNotMatch(codebaseMemory, /KHEREP_MCP_/);
  assert.doesNotMatch(config, new RegExp(FIXTURE_AUTHORIZATION));
  const n8n = mcpTable(config, "n8n");
  assert.ok(n8n.includes(`args = [${JSON.stringify(result.targets.registryRuntime)}]`));
  assert.match(n8n, /NODE_EXTRA_CA_CERTS/);
  assert.doesNotMatch(n8n, /NODE_TLS_REJECT_UNAUTHORIZED/);
  // The operator's own atlassian table wins over the managed v2 render.
  assert.equal(occurrences(config, "[mcp_servers.atlassian]"), 1);
  assert.match(mcpTable(config, "atlassian"), /command = "legacy"/);
  assert.equal(config.includes("[mcp_servers.openaiDeveloperDocs]"), true);
  assert.equal(config.includes('command = "undefined"'), false);
  assert.match(mcpTable(config, "forge-knowledge"), /^required = false$/m);
  assert.doesNotMatch(config, /^required = true$/m);
  assert.ok(config.includes(`command = ${JSON.stringify(process.execPath)}`));
  assert.ok(config.includes(`args = [${JSON.stringify(result.targets.registryBridge)}]`));
  assert.ok(config.includes(`KHEREP_MCP_REGISTRY_FILE = ${JSON.stringify(installOptions.claudeRegistryFile)}`));
  assert.equal(occurrences(config, CONFIG_START), 1);
  assert.equal(result.receipt.memoryProvider, "unconfigured");
  assert.deepEqual(result.receipt.reasoningEffort, { status: "preserved-absent", value: null });
  assert.deepEqual(result.receipt.rootModelPolicy, { status: "not-applied" });
  assert.deepEqual(codexCalls.map(({ args }) => args), [["plugin", "marketplace", "list", "--json"], ["plugin", "marketplace", "add", "./marketplace", "--json"], ["plugin", "add", LOCAL_PLUGIN_ID]]);
  assert.ok(config.includes(process.execPath.replace(/\\/g, "\\\\")));
  assert.ok(config.includes("kherep-maestro-context.mts"));
  assert.equal(
    fs.readFileSync(result.targets.hook, "utf8"),
    fs.readFileSync(path.join(here, "hooks", "kherep-maestro-context.mts"), "utf8"),
  );
  const observationTarget = path.join(result.targets.hookDir, "codex-observation-turn-completion.mts");
  assert.equal(fs.readFileSync(observationTarget, "utf8"), renderedObservationHook(workspace));
  const stop = renderedHookGroup(config, "Stop");
  assert.equal(occurrences(stop, "codex-observation-stop.mts"), 0);
  assert.equal(occurrences(stop, "codex-acceptance-gate.mts"), 1);
  assert.equal(occurrences(stop, "codex-observation-turn-completion.mts"), 0);
  assert.equal(
    fs.readFileSync(result.targets.registryRuntime, "utf8"),
    fs.readFileSync(path.join(here, "..", "modules", "mcp-auth-bridge", "supergateway-secret-wrapper.mts"), "utf8"),
  );
  assert.ok(fs.existsSync(path.join(result.targets.localInference, "runner.mts")));
  for (const name of [
    "atl-jira.mts",
    "atl-jira-ccoder.mts",
    "atlassian-credentials.mts",
    "atlassian-cli-args.mts",
    "jira-adf.mts",
    "jira-config.mts",
    "jira-fields.mts",
    "jira-links.mts",
    "jira-search.mts",
    "jira-discovery.mts",
    "jira-transition-guard.mts",
    // OP-1405. The Confluence broker travels with the Jira set: same flat
    // tools directory, same projection.
    "atl-confluence.mts",
    "atl-confluence-ccoder.mts",
    "confluence-contract.mts",
    "confluence-content.mts",
    "confluence-pagination.mts",
    "confluence-drainage-rules.mts",
    "confluence-drainage-snapshot.mts",
    "confluence-drainage-scan.mts",
    "confluence-drainage-cli.mts",
    "confluence-evidence.mts",
    "confluence-evidence-report.mts",
    "confluence-evidence-io.mts",
    "confluence-evidence-cli.mts",
    "confluence-claim-text.mts",
    "confluence-observation-validate.mts",
    "confluence-revision-staleness.mts",
    "confluence-revision-staleness-git.mts",
    "confluence-local-manifest.mts",
    "confluence-local-cache.mts",
    "confluence-local-lock.mts",
    "confluence-local-encode.mts",
    "confluence-local-scorer.mts",
    "confluence-semantic-local.mts",
    "confluence-local-channel.mts",
    "confluence-local-client.mts",
    "confluence-local-worker.mts",

    "confluence-session.mts",
  ]) {
    const target = path.join(workspace, "tools", name);
    const source = path.join(here, "..", "modules", "atl-jira-brokers", name);
    assert.ok(fs.existsSync(target), `${name} must be installed into the workspace`);
    assert.equal(fs.readFileSync(target, "utf8"), fs.readFileSync(source, "utf8"));
  }
  await import(pathToFileURL(path.join(workspace, "tools", "atl-jira.mts")).href);
  await import(pathToFileURL(path.join(workspace, "tools", "atl-jira-ccoder.mts")).href);
  // The import proves the flat layout: a relative import that only resolves in
  // the checkout would throw right here.
  await import(pathToFileURL(path.join(workspace, "tools", "atl-confluence.mts")).href);
  await import(pathToFileURL(path.join(workspace, "tools", "atl-confluence-ccoder.mts")).href);
  // OP-651: every capability the manifest declares as missing must reach the
  // receipt. degradedCapabilities used to be a hardcoded list, so a declared
  // gap could be absent from the very report meant to surface it.
  const declaredMissing = Object.entries(
    JSON.parse(fs.readFileSync(path.join(here, "parity", "capabilities.json"), "utf8")) as Record<string, unknown>,
  )
    .filter(([, entry]) => entry && typeof entry === "object" && ["missing", "unverified"].includes(String((entry as { status?: unknown }).status)))
    .map(([name]) => name);
  assert.ok(declaredMissing.length > 0, "fixture expects at least one declared-missing capability");
  for (const name of declaredMissing) {
    assert.ok(
      result.receipt.degradedCapabilities.includes(name),
      `capability "${name}" is declared missing but absent from the receipt`,
    );
  }
  assert.doesNotMatch(config, /codex-memory-(prompt|notify)/);
  assert.equal(fs.existsSync(path.join(result.targets.hookDir, "codex-memory-prompt.js")), false);
  assert.equal(fs.existsSync(path.join(result.targets.hookDir, "codex-memory-notify.js")), false);
  assert.ok(fs.existsSync(path.join(result.backupRoot, "AGENTS.md")));
  assert.ok(fs.existsSync(path.join(result.backupRoot, "config.toml")));
  assert.equal(fs.readFileSync(path.join(result.backupRoot, "skills", "kickoff", "SKILL.md"), "utf8"), "personal kickoff\n");
  assert.equal(fs.readFileSync(path.join(result.backupRoot, "agents", "win-agent.toml"), "utf8"), 'name = "personal"\n');
  assert.equal(result.receipt.projection.commands.find((entry) => entry.name === "kickoff")?.status, "replaced-with-backup");
  assert.equal(result.receipt.projection.agents.find((entry) => entry.name === "win-agent")?.status, "replaced-with-backup");
  // Issue #1010. No longer rendered, and the operator's own table is not retired.
  assert.equal(result.receipt.pluginMcpServers.some((entry) => entry.name === "context7"), false);
  assert.equal(result.receipt.retiredMcpServers.some((entry) => entry.name === "context7"), false);
  assert.equal(result.receipt.pluginMcpServers.find((entry) => entry.name === "atlassian")?.status, "preserved-existing");
  assert.equal(result.receipt.atlassianMcp.status, "preserved-existing");
  assert.deepEqual(
    result.receipt.retiredMcpServers.find((entry) => entry.name === "rovo"),
    { name: "rovo", status: "absent" },
  );
  assert.equal(result.receipt.pluginMcpServers.find((entry) => entry.name === "openaiDeveloperDocs")?.status, "configured");
  assert.deepEqual(
    result.receipt.mcpServers.find((entry) => entry.name === "codebase-memory-mcp"),
    { name: "codebase-memory-mcp", status: "configured", transport: "stdio" },
  );
  assert.deepEqual(
    result.receipt.mcpServers.find((entry) => entry.name === "forge-knowledge"),
    { name: "forge-knowledge", status: "configured", transport: "http" },
  );
  assert.deepEqual(
    result.receipt.mcpServers.find((entry) => entry.name === "n8n"),
    { name: "n8n", status: "configured", transport: "stdio" },
  );
  assert.doesNotMatch(JSON.stringify(result.receipt), new RegExp(FIXTURE_AUTHORIZATION));
  assert.equal(result.receipt.canonicalTargetPolicy.mode, "replace-with-backup");
});

// Issue #212. An upgrade used to replace the operator's value with "xhigh".
test("install keeps the operator's reasoning effort and reports it", async (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const operator = "model_reasoning_effort = \"low\"  # operator choice";
  fs.writeFileSync(configTarget, `model = "fixture"\n${operator}\n`, "utf8");
  const result = install({ ...installOptions, platform: "darwin" });
  const config = fs.readFileSync(configTarget, "utf8");
  assert.ok(config.includes(`\n${operator}\n`));
  assert.equal(occurrences(config, "model_reasoning_effort"), 1);
  assert.deepEqual(result.receipt.reasoningEffort, { status: "preserved-existing", value: "low" });
});
// Issue #304. An older installer rendered the v1 rovo table inside the managed
// block and no atlassian table. On the reported host the operator removed that
// rovo table in the Codex app, which also appended an app connector table. No
// rovo table is the wanted state, and the connector table is the operator's.
const OLD_ROVO_TABLE = '[mcp_servers.rovo]\nenabled = true\nrequired = false\nurl = "https://rovo.example.invalid/mcp"\n'
  + "startup_timeout_sec = 30.0\ntool_timeout_sec = 60.0\n\n";
const COMMENTED_ROVO_TABLE = OLD_ROVO_TABLE.replace("required = false\n", "required = false\n# operator note on rovo\n");
const DOCS_HEADER = "[mcp_servers.openaiDeveloperDocs]";
for (const rovo of ["removed by the host", "still in the block", "still in the block with a comment between its keys"]) {
  test(`installs the v2 Atlassian server over an old block with rovo ${rovo}, beside a foreign app table`, (t) => {
    const { root, codexCalls, codexHome, installOptions } = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const configTarget = path.join(codexHome, "config.toml");
    install({ ...installOptions, installAtlassianTools: false });
    let old = fs.readFileSync(configTarget, "utf8");
    assert.equal(old.includes("[mcp_servers.atlassian]"), false);
    const table = rovo === "still in the block" ? OLD_ROVO_TABLE : COMMENTED_ROVO_TABLE;
    if (rovo !== "removed by the host") old = old.replace(DOCS_HEADER, `${table}${DOCS_HEADER}`);
    const foreign = "[apps.connector_0000]\nenabled = true\n";
    const seeded = `${old}\n${foreign}`;
    fs.writeFileSync(configTarget, seeded);
    const end = "# <<< Kherep Codex Maestro <<<";
    const outside = (text: string): string => text.slice(text.indexOf(end));

    const result = install(installOptions);
    const config = fs.readFileSync(configTarget, "utf8");
    assert.equal(occurrences(config, foreign), 1);
    assert.equal(outside(config), outside(seeded), "everything after the managed block, the app table included, is unchanged");
    assert.equal(config.includes("[mcp_servers.rovo]"), false);
    assert.equal(config.includes("# operator note on rovo"), false, "a comment of the removed table inside the block goes with it");
    assertServiceAccountAtlassian(config, result.targets.registryRuntime, installOptions.atlassianMcpTokenFile);
    assert.ok(config.indexOf("[mcp_servers.atlassian]") < config.indexOf(end));
    assert.equal(result.receipt.pluginMcpServers.find((entry) => entry.name === "atlassian")?.status, "configured");
    assert.deepEqual(result.receipt.atlassianMcp,
      { status: "configured", authentication: "secret-file-bearer", tokenSource: "option" });
    assert.deepEqual(result.receipt.retiredMcpServers.find((entry) => entry.name === "rovo"),
      { name: "rovo", status: rovo === "removed by the host" ? "absent" : "removed" });
    assert.equal(codexCalls.some(({ args }) => args.join(" ").includes("atlassian-rovo")), false);
    assert.equal(fs.readFileSync(install(installOptions).targets.config, "utf8"), config, "a reinstall is idempotent");

    // Dropping the optional tool set again removes only the managed v2 table.
    const without = fs.readFileSync(install({ ...installOptions, installAtlassianTools: false }).targets.config, "utf8");
    assert.equal(without.includes("[mcp_servers.atlassian]"), false);
    assert.equal(outside(without), outside(seeded));
  });
}

// Issue #987. The kherep-linkedin-cli server is retired: LinkedIn posting runs
// through the account-level connector. An install removes its table wherever it
// sits, inside the managed block or added by the operator after it, together
// with its sub-tables, and keeps every other table byte for byte.
const LINKEDIN_CLI_TABLE = "[mcp_servers.kherep-linkedin-cli]\nenabled = true\nrequired = false\n"
  + 'url = "https://kherep-linkedin-cli.example.invalid/mcp"\n\n';
const LINKEDIN_CLI_TOOL_TABLE = '[mcp_servers.kherep-linkedin-cli.tools.post]\napproval_mode = "prompt"\n\n';
for (const placement of ["inside the managed block", "outside the managed block"]) {
  test(`retires a kherep-linkedin-cli table ${placement}`, (t) => {
    const { root, codexHome, installOptions } = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const configTarget = path.join(codexHome, "config.toml");
    const current = fs.readFileSync(install(installOptions).targets.config, "utf8");
    const docsAt = current.indexOf(DOCS_HEADER);
    assert.ok(docsAt > 0 && docsAt < current.indexOf(CONFIG_END), "openaiDeveloperDocs renders inside the block");
    const operator = '[mcp_servers.keep]\ncommand = "keep"\n';
    const expected = `${current}\n${operator}`;
    const seeded = placement === "inside the managed block"
      ? `${current.replace(DOCS_HEADER, `${LINKEDIN_CLI_TABLE}${DOCS_HEADER}`)}\n${operator}`
      : `${current}\n${LINKEDIN_CLI_TABLE}${LINKEDIN_CLI_TOOL_TABLE}${operator}`;
    fs.writeFileSync(configTarget, seeded);

    const result = install(installOptions);
    const config = fs.readFileSync(configTarget, "utf8");
    assert.equal(config.includes("kherep-linkedin-cli"), false);
    assert.equal(config, expected, "every other table, the operator's included, is unchanged");
    assert.equal(fs.readFileSync(path.join(result.backupRoot, "config.toml"), "utf8"), seeded);
    assert.deepEqual(result.receipt.retiredMcpServers.find((entry) => entry.name === "kherep-linkedin-cli"),
      { name: "kherep-linkedin-cli", status: "removed" });
    assert.equal(result.receipt.mcpServers.some((entry) => entry.name === "kherep-linkedin-cli"), false);

    const repeated = install(installOptions);
    assert.equal(fs.readFileSync(configTarget, "utf8"), config, "a reinstall is idempotent");
    assert.deepEqual(repeated.receipt.retiredMcpServers.find((entry) => entry.name === "kherep-linkedin-cli"),
      { name: "kherep-linkedin-cli", status: "absent" });
  });
}

// Issue #1010. Kherep no longer renders context7. The table an older install put
// into the managed block goes; a table of that name outside it is the operator's.
const OLD_CONTEXT7_TABLE = '[mcp_servers.context7]\nenabled = true\nrequired = false\ncommand = "npx"\n'
  + 'args = ["-y", "@upstash/context7-mcp@3.2.4"]\nstartup_timeout_sec = 30.0\ntool_timeout_sec = 60.0\n\n';
const CONTEXT7_APPROVAL = '[mcp_servers.context7.tools.resolve-library-id]\napproval_mode = "approve"\n\n';
function withOldContext7Table(config: string): string {
  const old = config.replace(DOCS_HEADER, `${OLD_CONTEXT7_TABLE}${DOCS_HEADER}`);
  assert.ok(old.includes(OLD_CONTEXT7_TABLE) && old.indexOf(OLD_CONTEXT7_TABLE) < old.indexOf(CONFIG_END));
  return old;
}
const context7Retirement = (result: ReturnType<typeof install>): string | undefined =>
  result.receipt.retiredMcpServers.find((entry) => entry.name === "context7")?.status;

test("removes the context7 table of an older block, a tool approval behind the end marker included", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const current = fs.readFileSync(install(installOptions).targets.config, "utf8");
  assert.equal(current.includes("context7"), false);
  const operator = '[mcp_servers.keep]\ncommand = "keep"\n';
  const expected = `${current}\n${operator}`;
  for (const approval of ["", CONTEXT7_APPROVAL]) {
    const seeded = `${withOldContext7Table(current)}\n${approval}${operator}`;
    fs.writeFileSync(configTarget, seeded);
    const result = install(installOptions);
    assert.equal(fs.readFileSync(configTarget, "utf8"), expected, "every other table is unchanged");
    assert.equal(fs.readFileSync(path.join(result.backupRoot, "config.toml"), "utf8"), seeded);
    assert.equal(context7Retirement(result), "removed");
  }
  // A block without the table is current.
  const repeated = install(installOptions);
  assert.equal(fs.readFileSync(configTarget, "utf8"), expected);
  assert.equal(context7Retirement(repeated), undefined);
});

// Without a main table in the managed block nothing of that name is Kherep's: a
// dotted or partly quoted main table keeps its sub-tables.
test("keeps context7 sub-tables while the managed block holds no context7 table", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const env = '[mcp_servers.context7.env]\nSAMPLE = "1"\n\n[mcp_servers.context7.tools.lookup]\napproval_mode = "approve"\n';
  const upgrade = (seeded: string): string => {
    fs.writeFileSync(configTarget, seeded);
    assert.equal(context7Retirement(install(installOptions)), undefined);
    return fs.readFileSync(configTarget, "utf8");
  };
  const dotted = `mcp_servers.context7.command = "personal-context7"\n\n${env}`;
  const installed = upgrade(dotted);
  assert.ok(installed.startsWith(dotted) && installed.includes(CONFIG_START));
  assert.equal(upgrade(installed), installed);

  const block = installed.slice(installed.indexOf(CONFIG_START), installed.indexOf(CONFIG_END) + CONFIG_END.length);
  const quoted = `[features]\nhooks = true\n\n${block}\n\n["mcp_servers".context7]\ncommand = "personal-context7"\n\n${env}`;
  assert.ok(upgrade(quoted).startsWith(quoted.trimEnd()));
  const dottedBehind = `mcp_servers.context7.command = "personal-context7"\n\n[features]\nhooks = true\n\n${block}\n\n${env}`;
  assert.ok(upgrade(dottedBehind).startsWith(dottedBehind.trimEnd()));
});

test("keeps an operator's context7 table outside the managed block byte for byte", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const current = fs.readFileSync(install(installOptions).targets.config, "utf8");
  const seeded = `${current}\n[mcp_servers.context7]  # mine\ncommand = "personal-context7"\n\n${CONTEXT7_APPROVAL}`;
  fs.writeFileSync(configTarget, seeded);
  const result = install(installOptions);
  assert.equal(fs.readFileSync(configTarget, "utf8"), seeded);
  assert.equal(context7Retirement(result), undefined);
});

// Issue #274. The split decides the side: the table goes where it stayed in the
// block; behind the end marker it reads as the operator's, like the table of
// every other plugin server there.
test("upgrades a split block that still has the old context7 table", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  const current = fs.readFileSync(install(installOptions).targets.config, "utf8");
  const upgrade = (seeded: string): { config: string; status: string | undefined } => {
    fs.writeFileSync(configTarget, seeded);
    const result = install(installOptions);
    return { config: fs.readFileSync(configTarget, "utf8"), status: context7Retirement(result) };
  };
  const inside = splitByTrust(withOldContext7Table(current), DOCS_HEADER);
  assert.ok(inside.head.includes("[mcp_servers.context7]"));
  const removed = upgrade(inside.config);
  assert.equal(removed.config.includes("context7"), false);
  assert.deepEqual(removed, { config: upgrade(splitByTrust(current, DOCS_HEADER).config).config, status: "removed" });
  assert.deepEqual(upgrade(removed.config), { config: removed.config, status: undefined });

  const behind = splitByTrust(withOldContext7Table(current));
  assert.ok(behind.tail.includes(OLD_CONTEXT7_TABLE));
  const kept = upgrade(behind.config);
  assert.equal(kept.status, undefined);
  assert.equal(occurrences(kept.config, "[mcp_servers.context7]"), 1);
  assert.ok(kept.config.slice(kept.config.indexOf(CONFIG_END)).includes(OLD_CONTEXT7_TABLE));
  assert.deepEqual(upgrade(kept.config), kept);
});

// The control for the tests above: only the retired name lets an old block pass,
// and the render that still had the entry refuses a block without its table.
test("refuses the old context7 block without the retired name, and the old render a block without the table", () => {
  const openaiDeveloperDocs = { url: "https://docs.example.invalid/mcp" };
  const before = { ...BLOCK_OPTIONS, pluginMcpServers: { context7: { command: "npx", args: ["-y", "fixture"] }, openaiDeveloperDocs } };
  const dropped = { ...BLOCK_OPTIONS, pluginMcpServers: { openaiDeveloperDocs } };
  const retired = { ...dropped, retiredMcpServerNames: ["context7"] };
  const old = prepareManagedConfig("", before).config;
  const fresh = prepareManagedConfig("", dropped).config;
  assert.throws(() => prepareManagedConfig(old, dropped), REFUSAL);
  assert.equal(prepareManagedConfig(old, retired).config, fresh);
  assert.throws(() => prepareManagedConfig(fresh, before), REFUSAL);
  const unchanged = prepareManagedConfig(fresh, retired);
  assert.deepEqual([unchanged.config, unchanged.managedFragment], [fresh, "current"]);
});

// Issue #376. The managed Atlassian table: the secret-file wrapper with the
// Codex service account's key file, and executeDestructive behind a prompt.
function assertServiceAccountAtlassian(config: string, runtime: string, tokenFile: string): void {
  const table = mcpTable(config, "atlassian");
  assert.ok(table.includes(`command = ${JSON.stringify(process.execPath)}`), table);
  assert.ok(table.includes(`args = [${JSON.stringify(runtime)}]`), table);
  assert.ok(table.includes(`env = { KHEREP_MCP_AUTH_FILE = ${JSON.stringify(tokenFile)}, `
    + 'KHEREP_MCP_ENDPOINT = "https://mcp.atlassian.com/v2/mcp" }'), table);
  assert.doesNotMatch(table, /^url = /m);
  assert.ok(config.includes('[mcp_servers.atlassian.tools.executeDestructive]\napproval_mode = "prompt"'));
}

// The block an install before issue #376 wrote: the native OAuth url table.
function withNativeAtlassianTable(config: string, tokenFile: string, runtime: string): string {
  const table = mcpTable(config, "atlassian");
  const native = '[mcp_servers.atlassian]\nenabled = true\nrequired = false\nurl = "https://mcp.atlassian.com/v2/mcp"\n'
    + "startup_timeout_sec = 30.0\ntool_timeout_sec = 60.0";
  const prompt = '\n\n[mcp_servers.atlassian.tools.executeDestructive]\napproval_mode = "prompt"';
  assert.ok(table.includes(JSON.stringify(tokenFile)) && table.includes(JSON.stringify(runtime)));
  const replaced = config.replace(`${table.trimEnd()}${prompt}`, native);
  assert.notEqual(replaced, config);
  return replaced;
}

test("replaces the native OAuth Atlassian table with the service-account table", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = install(installOptions);
  const current = fs.readFileSync(first.targets.config, "utf8");
  const operator = '\n[mcp_servers.keep]\ncommand = "keep"\n';
  const old = `${withNativeAtlassianTable(current, installOptions.atlassianMcpTokenFile, first.targets.registryRuntime)}${operator}`;
  assert.match(old, /^url = "https:\/\/mcp\.atlassian\.com\/v2\/mcp"$/m);
  fs.writeFileSync(path.join(codexHome, "config.toml"), old);

  const result = install(installOptions);
  const config = fs.readFileSync(result.targets.config, "utf8");
  assertServiceAccountAtlassian(config, result.targets.registryRuntime, installOptions.atlassianMcpTokenFile);
  assert.equal(occurrences(config, "[mcp_servers.atlassian]"), 1);
  assert.ok(config.endsWith(operator));
  assert.equal(fs.readFileSync(install(installOptions).targets.config, "utf8"), config, "a reinstall is idempotent");
});

test("without a usable key file no Atlassian table is written and nothing falls back to OAuth", (t) => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = install(installOptions);
  const old = withNativeAtlassianTable(fs.readFileSync(first.targets.config, "utf8"),
    installOptions.atlassianMcpTokenFile, first.targets.registryRuntime);
  fs.writeFileSync(path.join(codexHome, "config.toml"), old);

  const missing = path.join(root, "operator", "absent.txt");
  const result = install({ ...installOptions, atlassianMcpTokenFile: missing });
  const config = fs.readFileSync(result.targets.config, "utf8");
  assert.equal(config.includes("[mcp_servers.atlassian"), false, "neither the OAuth table nor a service-account table");
  assert.deepEqual(result.receipt.atlassianMcp,
    { status: "skipped-token-file-missing", authentication: "secret-file-bearer", tokenSource: "option" });
  assert.match(String(result.atlassianMcpProblem), /KHEREP_ATL_MCP_TOKEN_FILE_CODEX|absent\.txt/);
  assert.equal(result.receipt.pluginMcpServers.some((entry) => entry.name === "atlassian"), false);
  // The Jira broker of the tool set still installs.
  assert.ok(fs.existsSync(path.join(workspace, "tools", "atl-jira.mts")));

  if (process.platform !== "win32") {
    fs.chmodSync(installOptions.atlassianMcpTokenFile, 0o644);
    const loose = install(installOptions);
    assert.equal(loose.receipt.atlassianMcp.status, "skipped-token-file-invalid");
    assert.equal(fs.readFileSync(loose.targets.config, "utf8").includes("[mcp_servers.atlassian"), false);
    fs.chmodSync(installOptions.atlassianMcpTokenFile, 0o600);
  }
  const restored = install(installOptions);
  assertServiceAccountAtlassian(fs.readFileSync(restored.targets.config, "utf8"),
    restored.targets.registryRuntime, installOptions.atlassianMcpTokenFile);
});

test("a key file that moved between installs is still the installer's own table", (t) => {
  const { root, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  install(installOptions);
  const moved = path.join(root, "operator", "rotated", "atl-mcp-credential-codex.txt");
  fs.mkdirSync(path.dirname(moved), { recursive: true });
  fs.writeFileSync(moved, `${"b".repeat(48)}\n`, { mode: 0o600 });
  const result = install({ ...installOptions, atlassianMcpTokenFile: moved });
  const config = fs.readFileSync(result.targets.config, "utf8");
  assertServiceAccountAtlassian(config, result.targets.registryRuntime, moved);
  assert.equal(config.includes(JSON.stringify(installOptions.atlassianMcpTokenFile)), false);
});

// Issue #397. Runs fn with none of the variables that select the Atlassian tool
// set or its key file, as on a plain upgrade.
const ATLASSIAN_ENV = ["KHEREP_INSTALL_ATLASSIAN_TOOLS", "KHEREP_ATL_MCP_TOKEN_FILE_CODEX", "KHEREP_ATL_MCP_TOKEN_FILE_CLAUDE",
  "KHEREP_ATL_CRED_FILE_CODEX", "KHEREP_ATL_CRED_FILE_CLAUDE"];
function withoutAtlassianEnv(fn: () => void): void {
  const before = Object.fromEntries(ATLASSIAN_ENV.map((key) => [key, process.env[key]]));
  try {
    for (const key of ATLASSIAN_ENV) delete process.env[key];
    fn();
  } finally {
    for (const key of ATLASSIAN_ENV) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
}

test("an upgrade keeps the managed Atlassian table with the key file it names", (t) => {
  const { root, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { atlassianMcpTokenFile, installAtlassianTools: _switch, ...plain } = installOptions;
  withoutAtlassianEnv(() => {
    const first = install(installOptions);
    const configured = fs.readFileSync(first.targets.config, "utf8");
    fs.rmSync(path.join(workspace, "tools", "atl-jira.mts"));

    for (const options of [plain, { ...plain, installAtlassianTools: true }]) {
      const upgraded = install(options);
      const config = fs.readFileSync(upgraded.targets.config, "utf8");
      assert.equal(config, configured, "the table and its key file stay");
      assertServiceAccountAtlassian(config, upgraded.targets.registryRuntime, atlassianMcpTokenFile);
      assert.deepEqual(upgraded.receipt.atlassianMcp,
        { status: "configured", authentication: "secret-file-bearer", tokenSource: "installed" });
      assert.equal(upgraded.atlassianMcpProblem, undefined);
      assert.ok(fs.existsSync(path.join(workspace, "tools", "atl-jira.mts")), "the rest of the tool set is refreshed");
    }
    // Opting out is the one way to drop it, and the receipt says so.
    process.env.KHEREP_INSTALL_ATLASSIAN_TOOLS = "0";
    const removed = install(plain);
    assert.equal(fs.readFileSync(removed.targets.config, "utf8").includes("[mcp_servers.atlassian"), false);
    assert.deepEqual(removed.receipt.atlassianMcp, { status: "removed" });
    delete process.env.KHEREP_INSTALL_ATLASSIAN_TOOLS;
    assert.deepEqual(install(plain).receipt.atlassianMcp, { status: "not-requested" });
  });
});

test("an upgrade refuses to drop the managed Atlassian table when its key file is unusable", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { atlassianMcpTokenFile, installAtlassianTools: _switch, ...plain } = installOptions;
  withoutAtlassianEnv(() => {
    const configured = fs.readFileSync(install(installOptions).targets.config, "utf8");
    fs.rmSync(atlassianMcpTokenFile);
    const missing = path.join(root, "operator", "absent.txt");
    for (const options of [plain, { ...plain, installAtlassianTools: true }, { ...installOptions, atlassianMcpTokenFile: missing }]) {
      assert.throws(() => install(options), (error: Error) => {
        assert.match(error.message, /Refusing to remove the managed mcp_servers\.atlassian table/);
        assert.match(error.message, /KHEREP_ATL_MCP_TOKEN_FILE_CODEX/);
        assert.match(error.message, /KHEREP_INSTALL_ATLASSIAN_TOOLS=0/);
        assert.equal(error.message.includes("a".repeat(16)), false, "the message never holds a key");
        return true;
      });
      assert.equal(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"), configured, "nothing is written");
    }
  });
});

test("Codex reads only its own key file variable and refuses another identity's file", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { atlassianMcpTokenFile: _option, ...options } = installOptions;
  const keys = ["KHEREP_ATL_MCP_TOKEN_FILE_CODEX", "KHEREP_ATL_MCP_TOKEN_FILE_CLAUDE",
    "KHEREP_ATL_CRED_FILE_CODEX", "KHEREP_ATL_CRED_FILE_CLAUDE"];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    process.env.KHEREP_ATL_MCP_TOKEN_FILE_CLAUDE = installOptions.atlassianMcpTokenFile;
    const ignored = install(options);
    assert.equal(ignored.receipt.atlassianMcp.status, "skipped-token-file-missing");
    assert.equal(ignored.receipt.atlassianMcp.tokenSource, "default");
    assert.match(String(ignored.atlassianMcpProblem), new RegExp(
      path.join(codexHome, "kherep", "atl-mcp-credential-codex.txt").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    process.env.KHEREP_ATL_MCP_TOKEN_FILE_CODEX = installOptions.atlassianMcpTokenFile;
    const shared = install(options);
    assert.equal(shared.receipt.atlassianMcp.status, "skipped-token-file-shared");
    assert.equal(shared.receipt.atlassianMcp.tokenSource, "env");

    delete process.env.KHEREP_ATL_MCP_TOKEN_FILE_CLAUDE;
    process.env.KHEREP_ATL_CRED_FILE_CODEX = installOptions.atlassianMcpTokenFile;
    assert.equal(install(options).receipt.atlassianMcp.status, "skipped-token-file-shared");

    delete process.env.KHEREP_ATL_CRED_FILE_CODEX;
    const configured = install(options);
    assert.equal(configured.receipt.atlassianMcp.status, "configured");
    assert.equal(configured.receipt.atlassianMcp.tokenSource, "env");
    const receipt = JSON.stringify(configured.receipt);
    assert.equal(receipt.includes(installOptions.atlassianMcpTokenFile), false, "the receipt names no key file");
    assert.equal(receipt.includes("a".repeat(48)), false, "the receipt never holds the key");
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});
test("default install projects observation delivery without optional Jira tooling", async (t) => {
  const { root, codexCalls, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { ...installOptions, installAtlassianTools: false };
  const jira = path.join(workspace, "tools", "atl-jira.mts");
  const retired = path.join(workspace, "tools", "atl-jira.mjs");
  fs.mkdirSync(path.dirname(jira), { recursive: true });
  fs.writeFileSync(jira, "operator-owned-current\n");
  const jiraBefore = fs.readFileSync(jira);
  fs.writeFileSync(retired, "operator-owned-retired\n");

  const result = install(options);
  const observationAgent = fs.readFileSync(
    path.join(codexHome, "agents", "codex-obs.toml"),
    "utf8",
  );
  assert.match(observationAgent, /^sandbox_mode = "read-only"$/m);
  // The installed dispatch guard reads the selection the projection wrote (issue #737: no model pin).
  const obsModel = observationAgent.match(/^model = "(.*)"$/m)?.[1] ?? "";
  const installedGuard = path.join(result.targets.hookDir, "codex-dispatch-contract-guard.mts");
  assert.deepEqual(fs.readFileSync(installedGuard), fs.readFileSync(path.join(here, "hooks", "dispatch-contract-guard.mts")));
  assert.deepEqual(fs.readFileSync(path.join(result.targets.hookDir, "codex-blocker-advisor-dispatch.mts")),
    fs.readFileSync(path.join(here, "hooks", "blocker-advisor-dispatch.mts")));
  const installedCapabilities = JSON.parse(fs.readFileSync(
    path.join(result.targets.hookDir, "..", "parity", "capabilities.json"), "utf8")) as Capabilities;
  assert.equal((installedCapabilities.modelResolution as { selectionId: string }).selectionId, result.receipt.modelResolution.selectionId);
  assert.deepEqual(installedCapabilities.projectedAgents, result.receipt.projection.agentDefaults);
  assert.equal(installedCapabilities.agents["claude-obs"].model, obsModel);
  const guard = (extra: Record<string, unknown>): string => spawnSync(process.execPath, [installedGuard], {
    encoding: "utf8",
    input: JSON.stringify({ tool_name: "spawn_agent", tool_input: { task_name: "obs", message: "m", agent_type: "codex-obs", ...extra } }),
  }).stdout;
  assert.ok(guard({ model: "opus" }).includes("Unsupported Kherep agent model: opus"));
  assert.match(guard({}), /Observation brief format/, "no model is no pin violation; the brief is still checked");
  // Issue #331. The installed guard loads the brief check from its lib sibling.
  assert.match(guard({ model: obsModel }), /Observation brief format: the brief marks no finding/);
  assert.equal(guard({ model: obsModel, message: "- measured: code kherep@2733b35e2c102ac54295568509c68b18b6d92cab -- t.mts `node t.mts` -> 1 pass\n- relayed: the operator" }), "");

  assert.deepEqual(fs.readFileSync(jira), jiraBefore);
  assert.equal(fs.readFileSync(retired, "utf8"), "operator-owned-retired\n");
  for (const name of [
    "atlassian-credentials.mts",
    "atlassian-cli-args.mts",
    "atl-confluence.mts",
    "confluence-contract.mts",
    "confluence-content.mts",
    "confluence-pagination.mts",
    "confluence-drainage-rules.mts",
    "confluence-drainage-snapshot.mts",
    "confluence-drainage-scan.mts",
    "confluence-drainage-cli.mts",
    "confluence-evidence.mts",
    "confluence-evidence-report.mts",
    "confluence-evidence-io.mts",
    "confluence-evidence-cli.mts",
    "confluence-claim-text.mts",
    "confluence-observation-validate.mts",
    "confluence-revision-staleness.mts",
    "confluence-revision-staleness-git.mts",
    "confluence-local-manifest.mts",
    "confluence-local-cache.mts",
    "confluence-local-lock.mts",
    "confluence-local-encode.mts",
    "confluence-local-scorer.mts",
    "confluence-semantic-local.mts",
    "confluence-local-channel.mts",
    "confluence-local-client.mts",
    "confluence-local-worker.mts",

    "confluence-session.mts",
    "confluence-related.mts",
    "confluence-model-gates.mts",
    "confluence-model-runner.mts",
    "confluence-semantic-pool.mts",
    "confluence-semantic-model.mts",
    "confluence-codex-http.mts",
    "confluence-codex-responses.mts",
    "confluence-codex-metadata.mts",
    "confluence-codex-auth.mts",
    "confluence-codex-windows.mts",
    "confluence-codex-platform.mts",
    "confluence-codex-macos.mts",
    "confluence-codex-macos-native.mts",
    "confluence-codex-macos-pipe.mts",
    "confluence-semantic-twg.mts",
    "confluence-page-cli.mts",
    "confluence-space-index.mts",
    "confluence-text-search.mts",
    "confluence-semantic.mts",
    "confluence-neighbours.mts",
    "confluence-neighbour-cli.mts",
    "confluence-topic-query.mts",
    "confluence-candidates.mts",
    "confluence-stitch.mts",
    "confluence-list-cli.mts",
    "confluence-runtime-label.mts",
    "confluence-label-cli.mts",
  ]) {
    const target = path.join(workspace, "tools", name);
    const source = path.join(here, "..", "modules", "atl-jira-brokers", name);
    assert.deepEqual(fs.readFileSync(target), fs.readFileSync(source), name);
  }
  assert.equal(fs.existsSync(path.join(workspace, "tools", "atl-jira-ccoder.mts")), false);
  assert.equal(fs.existsSync(path.join(workspace, "tools", "atl-confluence-ccoder.mts")), false);
  await import(pathToFileURL(path.join(workspace, "tools", "atl-confluence.mts")).href);
  const installedObservationHookPath = path.join(
    result.targets.hookDir,
    "codex-observation-turn-completion.mts",
  );
  const installedObservationHook = fs.readFileSync(installedObservationHookPath, "utf8");
  const hookRun = spawnSync(process.execPath, [installedObservationHookPath], {
    encoding: "utf8",
    input: JSON.stringify({ stop_hook_active: false }),
  });
  assert.equal(hookRun.status, 0, hookRun.stderr);
  assert.equal(withoutTypeStrippingWarning(hookRun.stderr), "");
  const hookDecision = JSON.parse(hookRun.stdout) as { reason: string };
  assert.match(hookDecision.reason, /mcp__kherep_observations__publish_observations/);
  assert.doesNotMatch(hookDecision.reason, /node '|atl-confluence/);
  assert.doesNotMatch(installedObservationHook, /__KHEREP_SELECTED_WORKSPACE__/);
  assert.doesNotMatch(installedObservationHook, /D:\/Workspaces/i);
  assert.ok(fs.existsSync(path.join(workspace, "tools", "atl-confluence.mts")));
  const instructionsLine = observationAgent.split("\n")
    .find((line) => line.startsWith("developer_instructions = "))!;
  const instructions = JSON.parse(instructionsLine.slice("developer_instructions = ".length)) as string;
  const publisherSection = instructions.split("## Codex publication mode\n")[1]!.split("\n## What an observation is")[0]!;
  assert.match(publisherSection, /mcp__kherep_observations__publish_observations/);
  assert.match(publisherSection, /NO further publication/);
  assert.match(publisherSection, /Maestro independently validates/);
  assert.match(observationAgent, /title.*bodyStorage.*evidence.*labels.*placement/s);
  assert.doesNotMatch(observationAgent, /trusted Maestro main thread is the Codex publisher/);
  assert.ok(fs.existsSync(path.join(workspace, "tools", "observation-stdio.mts")));
  assert.match(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"), /enabled_tools = \["publish_observations","related_candidates"\]/);
  assert.equal(result.receipt.pluginMcpServers.some((entry) => entry.name === ATLASSIAN_MCP_SERVER), false);
  assert.equal(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8").includes("[mcp_servers.atlassian]"), false);
  assert.deepEqual(codexCalls.filter(({ args }) => args[1] === "add").map(({ args }) => args), [["plugin", "add", LOCAL_PLUGIN_ID]]);
});
test("normal reinstall preserves the previously validated operator adapter", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configured = installOptions.mcpCompatibility.operatorBindings.n8n;
  const { caFile: _caFile, ...binding } = configured;
  install({
    ...installOptions,
    mcpCompatibility: {
      operatorBindings: { n8n: { ...binding, tlsMode: "legacy-disabled" as const } },
    },
  });
  const before = mcpTable(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"), "n8n");
  assert.match(before, /NODE_TLS_REJECT_UNAUTHORIZED = "0"/);

  const { mcpCompatibility: _compatibility, ...normalInstall } = installOptions;
  const repeated = install(normalInstall);
  const after = mcpTable(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"), "n8n");

  assert.equal(after, before);
  assert.deepEqual(
    repeated.receipt.mcpServers.find((entry) => entry.name === "n8n"),
    { name: "n8n", status: "preserved-existing" },
  );
});
test("is idempotent and backs up the previously managed projection", (t) => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = install(installOptions);
  const staleSkill = path.join(codexHome, "skills", "stale-plugin-skill", "SKILL.md");
  fs.mkdirSync(path.dirname(staleSkill), { recursive: true });
  fs.writeFileSync(staleSkill, "stale managed skill\n");
  const priorReceipt = JSON.parse(fs.readFileSync(first.targets.receipt, "utf8"));
  priorReceipt.projection.skills.push({ name: "stale-plugin-skill", source: "fixture", status: "projected" });
  priorReceipt.projection.skills.push({ name: "../orchestra", source: "hostile", status: "projected" });
  fs.writeFileSync(first.targets.receipt, `${JSON.stringify(priorReceipt, null, 2)}\n`);
  const sentinel = path.join(codexHome, "orchestra", "sentinel.txt");
  fs.writeFileSync(sentinel, "keep unrelated state\n");
  const brokerTarget = path.join(workspace, "tools", "atl-jira.mts");
  fs.writeFileSync(brokerTarget, "local broker drift\n", "utf8");
  const second = install(installOptions);
  const agents = fs.readFileSync(second.targets.agents, "utf8");
  const config = fs.readFileSync(second.targets.config, "utf8");
  assert.equal(occurrences(agents, AGENTS_START), 1);
  assert.equal(occurrences(config, CONFIG_START), 1);
  for (const relative of [
    "AGENTS.md",
    "config.toml",
    path.join("hooks", "kherep-maestro-context.mts"),
    path.join("hooks", "kherep-maestro", "codex-observation-turn-completion.mts"),
    path.join("orchestra", "ROUTING.md"),
    path.join("orchestra", "registry-http-bridge.mts"),
    path.join("orchestra", "supergateway-secret-wrapper.mts"),
  ]) {
    assert.ok(fs.existsSync(path.join(second.backupRoot, relative)));
  }
  assert.deepEqual(
    fs.readFileSync(path.join(second.backupRoot, "hooks", "kherep-maestro", "codex-observation-turn-completion.mts")),
    Buffer.from(renderedObservationHook(workspace)),
  );
  assert.equal(occurrences(renderedHookGroup(config, "Stop"), "codex-observation-turn-completion.mts"), 0);
  assert.equal(occurrences(renderedHookGroup(config, "Stop"), "codex-acceptance-gate.mts"), 1);
  assert.equal(fs.existsSync(staleSkill), false);
  assert.equal(
    fs.readFileSync(path.join(second.backupRoot, "skills", "stale-plugin-skill", "SKILL.md"), "utf8"),
    "stale managed skill\n",
  );
  assert.deepEqual(second.receipt.projection.removed?.skills, ["stale-plugin-skill"]);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "keep unrelated state\n");
  assert.equal(
    fs.readFileSync(path.join(second.backupRoot, "workspace", "tools", "atl-jira.mts"), "utf8"),
    "local broker drift\n",
  );
  assert.equal(
    fs.readFileSync(brokerTarget, "utf8"),
    fs.readFileSync(path.join(here, "..", "modules", "atl-jira-brokers", "atl-jira.mts"), "utf8"),
  );
});
