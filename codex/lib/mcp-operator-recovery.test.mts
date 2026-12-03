import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { projectOperatorBinding, recoverManagedMcpProjection, recoverManagedOperatorBinding } from "./mcp-operator-binding.mts";
import { renderMcpServer, renderRegistryMcpServer } from "./parity-config.mts";

const markers = { start: "# >>> synthetic managed >>>", end: "# <<< synthetic managed <<<" };
const ENDPOINT = "https://automation.example.test/mcp";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-mcp-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const authFile = path.join(root, "auth.token"), caFile = path.join(root, "ca.pem");
  fs.writeFileSync(authFile, "synthetic\n", { mode: 0o600 });
  fs.writeFileSync(caFile, "synthetic\n", { mode: 0o600 });
  return {
    authFile, caFile, node: path.join(root, "node"), runtime: path.join(root, "wrapper.mts"),
    registry: path.join(root, "registry.json"), registryBridge: path.join(root, "bridge.mts"),
  };
}
type Fixture = ReturnType<typeof fixture>;

// A later table ends the recovered table's range; a table that is the last one before the end
// marker is #1120.
const managed = (table: string, before = "") => `${before}${markers.start}\n${table}\n\n[mcp_servers.after]\nenabled = true\n${markers.end}\n`;
const last = (table: string) => `${markers.start}\n${table}\n${markers.end}`;
const render = (target: Fixture, binding: Record<string, unknown> = {}) => renderMcpServer(projectOperatorBinding("n8n",
  { authentication: "secret-file-bearer", authFile: target.authFile, endpoint: ENDPOINT, ...binding }, target),
{ mcpServers: [], node: target.node, registry: "", registryBridge: "" });

test("projectOperatorBinding refuses non-HTTPS or non-URL endpoints and non-file or conflicting options", (t) => {
  const target = fixture(t);
  const binding = { authentication: "secret-file-bearer", authFile: target.authFile, endpoint: ENDPOINT };
  for (const endpoint of ["not a url", "http://automation.example.test/mcp", `${ENDPOINT}?x=1`, `${ENDPOINT}#x`, "https://user@automation.example.test/"]) {
    assert.throws(() => projectOperatorBinding("n8n", { ...binding, endpoint }, target), /^Error: MCP operator binding endpoint is invalid$/, endpoint);
  }
  for (const change of [{ authentication: "token" }, { authFile: path.dirname(target.authFile) }, { authFile: 1 }, { caFile: "ca.pem" },
    { tlsMode: "disabled" }]) {
    assert.throws(() => projectOperatorBinding("n8n", { ...binding, ...change }, target), /^Error: MCP operator binding is invalid$/, JSON.stringify(change));
  }
  for (const value of [null, [], "binding"]) {
    assert.throws(() => projectOperatorBinding("n8n", value, target), /^Error: MCP operator binding is unsupported$/);
  }
});

test("recovers each exact operator binding form rendered inside the managed block", (t) => {
  const target = fixture(t);
  for (const binding of [{}, { caFile: target.caFile }, { tlsMode: "legacy-disabled" }]) {
    const expected = projectOperatorBinding("n8n", { authentication: "secret-file-bearer", authFile: target.authFile, endpoint: ENDPOINT, ...binding }, target);
    assert.deepEqual(recoverManagedOperatorBinding("n8n", managed(render(target, binding)), target, markers), expected);
    assert.deepEqual(recoverManagedMcpProjection("n8n", managed(render(target, binding)), target, markers), expected);
  }
});

test("recovers a final n8n binding immediately before the managed end marker", (t) => {
  const target = fixture(t);
  const binding = { authentication: "secret-file-bearer", authFile: target.authFile, endpoint: ENDPOINT, caFile: target.caFile };
  const expected = projectOperatorBinding("n8n", binding, target);
  const config = last(render(target, { caFile: target.caFile }));
  assert.deepEqual(recoverManagedOperatorBinding("n8n", config, target, markers), expected);
  assert.deepEqual(recoverManagedMcpProjection("n8n", config, target, markers), expected);
});

test("recovers a final registry MCP table before a separately headed operator section", (t) => {
  const target = fixture(t);
  const table = renderRegistryMcpServer("web", "web-source", "KHEREP_", { mcpServers: [], ...target });
  const config = `\uFEFF${last(table)}\n# operator note\n[profiles.operator]\nsetting = true\n`.replaceAll("\n", "\r\n");
  assert.deepEqual(recoverManagedMcpProjection("web", config, target, markers),
    { name: "web", transport: "http", authentication: "registry-bearer", sourceName: "web-source" });
});

test("recovers a final native HTTP MCP table and leaves post-marker comments outside it", (t) => {
  const target = fixture(t);
  const projection = { name: "web", transport: "http", authentication: "native", url: "https://mcp.example.test/mcp" } as const;
  const table = renderMcpServer(projection, { mcpServers: [], ...target });
  assert.deepEqual(recoverManagedMcpProjection("web", `${last(table)}\n# operator note\n`, target, markers), projection);
  assert.equal(recoverManagedMcpProjection("web", `${last(table)}\nextra = true\n`, target, markers), undefined);
});

test("recovery of a dotted MCP name ignores marker and header text in a multiline value", (t) => {
  const target = fixture(t);
  const name = "fixture.web";
  const projection = { name, transport: "http", authentication: "native", url: "https://mcp.example.test/mcp" } as const;
  const table = renderMcpServer(projection, { mcpServers: [], ...target });
  const note = `note = """\n[mcp_servers.${name}]\n${markers.end}\n"""\n`;
  assert.deepEqual(recoverManagedMcpProjection(name, note + last(table), target, markers), projection);
});

test("refuses misleading managed markers, earlier unmanaged tables and post-marker assignments", (t) => {
  const target = fixture(t);
  const table = render(target);
  const misplaced = [
    `description = """\n${markers.start}\n"""\n${table}\n${markers.end}\n`,
    `${markers.start}\n${last(table)}\n`,
    `${last(table)} suffix\n[profiles.operator]\nsetting = true\n`,
    `[mcp_servers.n8n]\nenabled = false\n${last(table)}\n`,
    `${last(table)}\n# this key is still part of n8n\nextra = true\n[profiles.operator]\nsetting = true\n`,
  ];
  for (const config of misplaced) {
    assert.equal(recoverManagedOperatorBinding("n8n", config, target, markers), undefined);
    assert.equal(recoverManagedMcpProjection("n8n", config, target, markers), undefined);
  }
});

test("does not recover an operator binding outside the managed block or for another name", (t) => {
  const target = fixture(t);
  const table = render(target);
  assert.equal(recoverManagedOperatorBinding("other", managed(table), target, markers), undefined);
  for (const config of [table, `${table}\n${markers.start}\n${markers.end}\n`, `${markers.end}\n${table}\n${markers.start}\n`,
    managed("[mcp_servers.other]\nenabled = true")]) {
    assert.equal(recoverManagedOperatorBinding("n8n", config, target, markers), undefined, config);
  }
});

test("does not recover an operator binding whose rendered lines differ", (t) => {
  const target = fixture(t);
  const table = render(target, { caFile: target.caFile });
  const lines = table.split("\n");
  const replaced = (index: number, line: string) => lines.map((row, at) => at === index ? line : row).join("\n");
  for (const variant of [
    `${table}\nextra = 1`,
    replaced(1, "enabled = false"), replaced(2, "required = true"), replaced(6, "startup_timeout_sec = 31.0"), replaced(7, "tool_timeout_sec = 61.0"),
    replaced(0, "[mcp_servers.n8n] # note"),
    replaced(3, "command = 5"), replaced(3, 'command = "\\q"'), replaced(3, `command = ${JSON.stringify(path.join(target.runtime, "other"))}`),
    replaced(4, "args = []"), replaced(4, `args = [${JSON.stringify(target.authFile)}]`),
    replaced(5, "env = {}"),
    replaced(5, lines[5]!.replace(/KHEREP_MCP_AUTH_FILE = "[^"]*"/, 'KHEREP_MCP_AUTH_FILE = "\\q"')),
    replaced(5, lines[5]!.replace(/KHEREP_MCP_ENDPOINT = "[^"]*"/, 'KHEREP_MCP_ENDPOINT = "\\q"')),
    replaced(5, lines[5]!.replace(/NODE_EXTRA_CA_CERTS = "[^"]*"/, 'NODE_EXTRA_CA_CERTS = "\\q"')),
    replaced(5, lines[5]!.replace(/NODE_EXTRA_CA_CERTS = "[^"]*"/, `NODE_EXTRA_CA_CERTS = ${JSON.stringify(path.join(path.dirname(target.caFile), "missing.pem"))}`)),
    replaced(5, lines[5]!.replace(ENDPOINT, "https://AUTOMATION.example.test/mcp")),
  ]) {
    assert.equal(recoverManagedOperatorBinding("n8n", managed(variant), target, markers), undefined, variant);
  }
});

test("recovers a managed registry-bearer bridge table and refuses near misses", (t) => {
  const target = fixture(t);
  const table = renderRegistryMcpServer("web", "web-source", "KHEREP_", { mcpServers: [], ...target });
  assert.deepEqual(recoverManagedMcpProjection("web", managed(table), target, markers),
    { name: "web", transport: "http", authentication: "registry-bearer", sourceName: "web-source" });
  for (const variant of [
    table,
    table.replace("web-source", "bad source"),
    table.replace(JSON.stringify(target.registryBridge), JSON.stringify(target.runtime)),
    table.replace(JSON.stringify(target.registry), JSON.stringify(target.authFile)),
    table.replace(JSON.stringify(target.node), JSON.stringify(target.runtime)),
    table.replace("required = false", "required = true"),
    table.replace(/^command = .*$/m, "command = 5"),
    table.replace(/^env = .*$/m, "env = {}"),
    "[mcp_servers.web]\nenabled = true",
  ]) {
    assert.equal(recoverManagedMcpProjection("web", variant === table ? table : managed(variant), target, markers), undefined, variant);
  }
});

test("recovers a managed native HTTP table and refuses invalid or non-canonical URLs", (t) => {
  const target = fixture(t);
  const table = (url: string) => ["[mcp_servers.web]", "enabled = true", "required = false", `url = ${JSON.stringify(url)}`,
    "startup_timeout_sec = 30.0", "tool_timeout_sec = 60.0"].join("\n");
  assert.deepEqual(recoverManagedMcpProjection("web", managed(table("https://mcp.example.test/mcp")), target, markers),
    { name: "web", transport: "http", authentication: "native", url: "https://mcp.example.test/mcp" });
  assert.deepEqual(recoverManagedMcpProjection("web", managed(table("http://localhost:8080/mcp"), "# operator\r\n"), target, markers),
    { name: "web", transport: "http", authentication: "native", url: "http://localhost:8080/mcp" });
  for (const variant of [
    table("http://mcp.example.test/mcp"),
    table("https://MCP.example.test/mcp"),
    table("https://mcp.example.test/mcp").replace("url = ", "url = 5 #"),
    table("https://mcp.example.test/mcp").replace("enabled = true", "enabled = false"),
    table("https://mcp.example.test/mcp").replace("required = false", "required = true"),
    table("https://mcp.example.test/mcp").replace("startup_timeout_sec = 30.0", "startup_timeout_sec = 1.0"),
    table("https://mcp.example.test/mcp").replace("tool_timeout_sec = 60.0", "tool_timeout_sec = 1.0"),
    table("https://mcp.example.test/mcp").replace("url = ", "uri = "),
    table("https://mcp.example.test/mcp").replace("[mcp_servers.web]", "[mcp_servers.'web']"),
  ]) {
    assert.equal(recoverManagedMcpProjection("web", managed(variant), target, markers), undefined, variant);
  }
});
