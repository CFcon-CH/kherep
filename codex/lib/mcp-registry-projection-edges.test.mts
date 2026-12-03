import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { classifyServer, projectRegistry } from "./mcp-registry-projection.mts";

const TOKEN = "Bearer synthetic-token-0123456789";

function tempRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-mcp-registry-edges-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function registryFile(t: TestContext, content: string): string {
  const file = path.join(tempRoot(t), "registry.json");
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

test("classifies native HTTP endpoints: HTTPS anywhere, plain HTTP only on loopback", () => {
  for (const url of ["https://mcp.example.test/mcp", "http://localhost:8080/mcp", "http://127.0.0.2/mcp", "http://[::1]:9000/mcp"]) {
    assert.deepEqual(classifyServer("web", { type: "http", url }), { name: "web", transport: "http", authentication: "native", url: new URL(url).href });
  }
  const bare = Object.assign(Object.create(null) as Record<string, unknown>, { type: "http", url: "https://mcp.example.test/" });
  assert.equal(classifyServer("web", bare).transport, "http", "a null-prototype definition is a plain object");
  for (const server of [
    { type: "http" },
    { type: "http", url: "not a url" },
    { type: "http", url: "https://user:secret@mcp.example.test/mcp" },
    { type: "http", url: "http://mcp.example.test/mcp" },
    { type: "http", url: "https://mcp.example.test/mcp?key=value" },
    { type: "http", url: "https://mcp.example.test/mcp#fragment" },
  ]) {
    assert.throws(() => classifyServer("web", server), /^Error: MCP server web: HTTP endpoint is invalid$/, JSON.stringify(server));
  }
  assert.throws(() => classifyServer("web", { type: "http", url: "https://mcp.example.test/", extra: 1 }), /HTTP fields are unsupported/);
});

test("classifies a single bearer header as registry-bearer under the registry source name", () => {
  const server = { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: TOKEN } };
  assert.deepEqual(classifyServer("web", server), { name: "web", transport: "http", authentication: "registry-bearer", sourceName: "web" });
  assert.deepEqual(classifyServer("web", server, { file: "/registry.json", sourceName: "source", options: {} }),
    { name: "web", transport: "http", authentication: "registry-bearer", sourceName: "source" });
  assert.equal(classifyServer("web", { ...server, url: "http://mcp.example.test/mcp" }).transport, "http", "the bridge may carry plain HTTP");
  assert.equal(classifyServer("web", { type: "http", url: "https://mcp.example.test/", headers: {} }).transport, "http");
  for (const headers of [
    { Authorization: TOKEN, Extra: "1" },
    { Authorization: "Bearer short" },
    { Authorization: "Basic synthetic-token-0123456789" },
    { Authorization: 1 },
    { Other: TOKEN },
  ]) {
    assert.throws(() => classifyServer("web", { ...server, headers }), /^Error: MCP server web: HTTP authentication is unsupported$/, JSON.stringify(headers));
  }
  assert.throws(() => classifyServer("web", { ...server, url: "ftp://mcp.example.test/" }), /HTTP authentication is unsupported/);
  assert.throws(() => classifyServer("web", { ...server, headers: [TOKEN] }), /HTTP headers are invalid/);
});

test("refuses invalid names, definitions and stdio environments", () => {
  assert.throws(() => classifyServer("bad name", {}), /^Error: MCP server name is invalid$/);
  assert.deepEqual(classifyServer("absent", undefined), { name: "absent", transport: "missing" });
  for (const server of [null, [], "node", new Date()]) {
    assert.throws(() => classifyServer("local", server), /^Error: MCP server local: server definition is invalid$/);
  }
  assert.throws(() => classifyServer("local", { command: "node", env: [] }), /stdio environment is invalid/);
  assert.throws(() => classifyServer("local", { command: "node", args: [1] }), /stdio arguments are invalid/);
  assert.deepEqual(classifyServer("local", { type: "stdio", command: "node" }), { name: "local", transport: "unsupported-stdio" });
});

test("validates legacy adapter options and requires the exact adapter shape", (t) => {
  const root = tempRoot(t);
  const node = path.join(root, "node"), bridge = path.join(root, "bridge.mts"), file = path.join(root, "registry.json");
  const env = { OLD_MCP_REGISTRY_FILE: file, OLD_MCP_SERVER_NAME: "src", OLD_MCP_ALLOW_INSECURE_HTTP: "1" };
  const context = (adapter: { node: string; bridge: string; envPrefix: string }) => ({ file, sourceName: "src", options: { legacyRegistryAdapters: [adapter] } });
  const valid = context({ node, bridge, envPrefix: "OLD_" });
  assert.deepEqual(classifyServer("n8n", { command: node, args: [bridge], env }, valid), { name: "n8n", transport: "legacy-registry-adapter" });
  for (const adapter of [{ node: "node", bridge, envPrefix: "OLD_" }, { node, bridge: "bridge.mts", envPrefix: "OLD_" }, { node, bridge, envPrefix: "old_" }]) {
    assert.throws(() => classifyServer("n8n", { command: node, args: [bridge], env }, context(adapter)), /^Error: Legacy MCP adapter options are invalid$/);
  }
  for (const server of [{ command: node, args: [bridge] }, { command: node, args: [""], env }, { command: node, env }]) {
    assert.deepEqual(classifyServer("n8n", server, valid), { name: "n8n", transport: "unsupported-stdio" }, JSON.stringify(server));
  }
  assert.deepEqual(classifyServer("n8n", { command: node, args: [bridge], env }, { file, sourceName: "src", options: {} }),
    { name: "n8n", transport: "unsupported-stdio" }, "no configured adapters");
});

test("projectRegistry refuses relative, missing-name and non-file sources", (t) => {
  assert.throws(() => projectRegistry("", ["local"]), /^Error: MCP registry path must be absolute$/);
  assert.throws(() => projectRegistry("relative.json", ["local"]), /^Error: MCP registry path must be absolute$/);
  assert.throws(() => projectRegistry(tempRoot(t), ["local"]), /^Error: MCP registry file is invalid$/);
  assert.throws(() => projectRegistry(registryFile(t, "[]"), ["local"]), /^Error: MCP registry structure is invalid$/);
  assert.throws(() => projectRegistry(registryFile(t, "{}"), ["local"], { sourceNames: { local: "../bad" } }), /^Error: MCP source name is invalid$/);
});

test("projectRegistry maps capability names to registry source names", (t) => {
  const file = registryFile(t, JSON.stringify({ mcpServers: { source: { type: "http", url: "https://mcp.example.test/" } } }));
  assert.deepEqual(projectRegistry(file, ["web", "other"], { sourceNames: { web: "source" } }), [
    { name: "web", transport: "http", authentication: "native", url: "https://mcp.example.test/" },
    { name: "other", transport: "missing" },
  ]);
  assert.deepEqual(projectRegistry(registryFile(t, "{}"), ["web"]), [{ name: "web", transport: "missing" }]);
});
