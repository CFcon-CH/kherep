import assert from "node:assert/strict";
import { test } from "node:test";

import { canonicalizeOwnedRegistryTable, replaceOwnedRegistryTransport, retireOwnedRegistryTable } from "./mcp-legacy-repair.mts";

const START = "# >>> Kherep Codex Maestro >>>";
const END = "# <<< Kherep Codex Maestro <<<";
const NODE = "/opt/runtime/node";
const BRIDGE = "/opt/orchestra/registry-http-bridge.mts";
const ENV = 'env = { LEGACY_MCP_REGISTRY_FILE = "private-registry", LEGACY_MCP_SERVER_NAME = "legacy-source", LEGACY_MCP_ALLOW_INSECURE_HTTP = "1" }';
const options = {
  name: "legacy", expectedNode: NODE, expectedBridge: BRIDGE,
  expectedRegistry: "private-registry", expectedSourceName: "legacy-source",
  oldPrefix: "LEGACY_", newPrefix: "KHEREP_", startMarker: START, endMarker: END,
};

function table(lines: { command?: string; args?: string; env?: string; extra?: string[] } = {}): string {
  return [
    "[mcp_servers.legacy]",
    "enabled = true",
    lines.command ?? `command = ${JSON.stringify(NODE)}`,
    lines.args ?? `args = [${JSON.stringify(BRIDGE)}]`,
    lines.env ?? ENV,
    ...(lines.extra ?? []),
    "tool_timeout_sec = 92.0",
    "",
  ].join("\n");
}

const unchanged = (config: string) => ({ config, migrated: false });

test("rejects invalid repair options before reading the config", () => {
  for (const bad of [{ name: "bad name" }, { oldPrefix: "legacy_" }, { newPrefix: "KHEREP" }]) {
    assert.throws(() => canonicalizeOwnedRegistryTable(table(), { ...options, ...bad }), /^Error: Legacy MCP table repair options are invalid$/);
  }
  assert.deepEqual(canonicalizeOwnedRegistryTable(table(), { ...options, newPrefix: "LEGACY_" }), unchanged(table()));
});

test("leaves tables whose command, args or flags are not exactly one owned value", () => {
  for (const config of [
    "[mcp_servers.other]\nenabled = true\n",
    table({ command: "" }),
    table({ command: 'command = "\\q"' }),
    table({ command: "command = node" }),
    table({ extra: [`command = ${JSON.stringify(NODE)}`] }),
    table({ args: `args = ${JSON.stringify(BRIDGE)}` }),
    table({ args: `args = [${JSON.stringify(BRIDGE)}` }),
    table({ extra: ["enabled = yes"] }),
    table({ extra: ["required = 1"] }),
  ]) {
    assert.deepEqual(canonicalizeOwnedRegistryTable(config, options), unchanged(config), config);
  }
});

test("leaves inline and subtable environments that are malformed, duplicated or misplaced", () => {
  const R = 'LEGACY_MCP_REGISTRY_FILE = "private-registry"', S = 'LEGACY_MCP_SERVER_NAME = "legacy-source"';
  const A = 'LEGACY_MCP_ALLOW_INSECURE_HTTP = "1"';
  const env = ["[mcp_servers.legacy.env]", R, S, A, ""].join("\n");
  for (const config of [
    table({ env: `env = { ${R}, ${R}, ${S} }` }),
    table({ env: `env = { ${R}, LEGACY_MCP_SERVER_NAME = "\\q", ${A} }` }),
    table({ env: `env = { ${R}, ${S} }` }),
    table({ env: "env = {}" }),
    table({ extra: [ENV] }),
    table() + env,
    table({ env: "env = 1" }) + env,
    table({ env: "" }) + "[mcp_servers.other]\n" + env,
    table({ env: "" }) + env.replace(S, `${S}\n${S}`),
    table({ env: "" }) + env.replace(S, "not an assignment"),
    table({ env: "" }) + env.replace(S, 'LEGACY_MCP_SERVER_NAME = "\\q"'),
    table({ env: `env = { ${R}, ${S}, LEGACY_MCP_ALLOW_INSECURE_HTTP = "0" }` }),
    table({ env: `env = { ${R}, ${S}, LEGACY_MCP_EXTRA = "1" }` }),
  ]) {
    assert.deepEqual(canonicalizeOwnedRegistryTable(config, options), unchanged(config), config);
  }
});

test("compares Windows paths without case or separator differences", () => {
  const windows = { ...options, expectedNode: "C:\\Kherep\\node.exe", expectedBridge: "C:\\Kherep\\bridge.mts" };
  const config = table({ command: 'command = "c:/kherep/NODE.EXE"', args: "args = ['C:\\Kherep\\bridge.mts']" });
  assert.equal(canonicalizeOwnedRegistryTable(config, windows).migrated, true);
  const posix = table({ command: `command = ${JSON.stringify(NODE.toUpperCase())}` });
  assert.equal(canonicalizeOwnedRegistryTable(posix, options).migrated, false, "POSIX paths stay case-sensitive");
});

test("retires only an owned table together with its subtables", () => {
  const config = table() + "\n[mcp_servers.legacy.tools.search]\napproval_mode = \"prompt\"\n\n[mcp_servers.keep]\nenabled = true\n";
  const result = retireOwnedRegistryTable(config, options);
  assert.equal(result.migrated, true);
  assert.equal(result.config, "[mcp_servers.keep]\nenabled = true\n");
  const foreign = table({ command: 'command = "/opt/other"' });
  assert.deepEqual(retireOwnedRegistryTable(foreign, options), unchanged(foreign));
});

test("replaces the transport of an owned table with a native HTTP endpoint and renames its headers", () => {
  const config = ["[mcp_servers.legacy]", "enabled = false", ENV, `command = ${JSON.stringify(NODE)}`, `args = [${JSON.stringify(BRIDGE)}]`,
    "tool_timeout_sec = 92.0", "", "[mcp_servers.legacy.tools.search]", 'approval_mode = "prompt"', "",
    START, "[mcp_servers.legacy.tools.inside]", END, ""].join("\r\n");
  const result = replaceOwnedRegistryTransport(config, { ...options, outputName: "renamed",
    projection: { name: "renamed", transport: "http", authentication: "native", url: "https://mcp.example.test/mcp" } });
  assert.equal(result.migrated, true);
  assert.equal(result.config, ["[mcp_servers.renamed]", "enabled = false", 'url = "https://mcp.example.test/mcp"',
    "tool_timeout_sec = 92.0", "", "[mcp_servers.renamed.tools.search]", 'approval_mode = "prompt"', "",
    START, "[mcp_servers.legacy.tools.inside]", END, ""].join("\r\n"));
});

test("replaces an env subtable with a stdio transport and keeps the name", () => {
  const config = table({ env: "" }).replace("\n\n", "\n") + "[mcp_servers.legacy.env]\n"
    + 'LEGACY_MCP_REGISTRY_FILE = "private-registry"\nLEGACY_MCP_SERVER_NAME = "legacy-source"\nLEGACY_MCP_ALLOW_INSECURE_HTTP = "1"\n';
  const stdio = (env?: Record<string, string>) => replaceOwnedRegistryTransport(config, { ...options, outputName: "legacy",
    projection: { name: "legacy", transport: "stdio", command: "/opt/bin/server", args: ["--a", "b"], ...(env ? { env } : {}) } });
  assert.deepEqual(stdio(), { migrated: true, config: ["[mcp_servers.legacy]", "enabled = true", 'command = "/opt/bin/server"',
    'args = ["--a", "b"]', "tool_timeout_sec = 92.0", ""].join("\n") });
  assert.match(stdio({ ONE: "1", TWO: "2" }).config, /^env = \{ ONE = "1", TWO = "2" \}$/m);
});

test("keeps the table for unsupported projections or tables it does not own", () => {
  const projection = { name: "legacy", transport: "http", authentication: "registry-bearer", sourceName: "x" } as const;
  assert.deepEqual(replaceOwnedRegistryTransport(table(), { ...options, outputName: "legacy", projection }), unchanged(table()));
  assert.deepEqual(replaceOwnedRegistryTransport(table(), { ...options, outputName: "legacy", projection: { name: "legacy", transport: "missing" } }),
    unchanged(table()));
  const managed = [START, table(), END, ""].join("\n");
  assert.deepEqual(replaceOwnedRegistryTransport(managed, { ...options, outputName: "legacy",
    projection: { name: "legacy", transport: "stdio", command: "/opt/bin/server", args: [] } }), unchanged(managed));
});
