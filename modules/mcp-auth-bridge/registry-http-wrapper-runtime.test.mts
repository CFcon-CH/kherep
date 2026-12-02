import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { globalNpmRoot, readRegistryServer, resolveRuntime } from "./registry-http-wrapper.mts";
import { npmRootInvocation, SUPERGATEWAY_VERSION } from "./supergateway-secret-wrapper.mts";

// Issue #1079. The registry guards the existing tests leave out, the npm global root lookup and the bridge
// entry point run end to end against a synthetic pinned supergateway package.

const bearer = `Bearer ${"s".repeat(32)}`;
const wrapper = path.join(import.meta.dirname, "registry-http-wrapper.mts");

function scratch(t: TestContext): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-registry-runtime-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function registry(t: TestContext, servers: Record<string, unknown>, root = scratch(t)): string {
  const file = path.join(root, "registry.json");
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
  return file;
}

function restoreEnv(t: TestContext, name: string): void {
  const saved = process.env[name];
  t.after(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
}

test("the registry reader refuses every unusable file, entry, endpoint and header", (t) => {
  const root = scratch(t);
  assert.throws(() => readRegistryServer("relative.json", "fixture"), /^Error: registry path must be absolute$/);
  assert.throws(() => readRegistryServer(undefined, "fixture"), /^Error: registry path must be absolute$/);
  assert.throws(() => readRegistryServer(path.join(root, "registry.json"), undefined), /^Error: server name is invalid$/);
  assert.throws(() => readRegistryServer(root, "fixture"), /^Error: registry file is invalid$/);
  const large = path.join(root, "large.json");
  fs.writeFileSync(large, " ".repeat(2_000_001), { mode: 0o600 });
  assert.throws(() => readRegistryServer(large, "fixture"), /^Error: registry file is invalid$/);

  const file = registry(t, {
    stdio: { type: "stdio", command: "synthetic" },
    bare: { type: "http", url: "https://mcp.example.test/mcp" },
    short: { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer short" } },
    basic: { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: `Basic ${"s".repeat(32)}` } },
    ftp: { type: "http", url: "ftp://mcp.example.test/mcp", headers: { Authorization: bearer } },
  });
  assert.throws(() => readRegistryServer(file, "absent"), /^Error: HTTP MCP server is missing$/);
  assert.throws(() => readRegistryServer(file, "stdio"), /^Error: HTTP MCP server is missing$/);
  for (const name of ["bare", "short", "basic"]) {
    assert.throws(() => readRegistryServer(file, name), /^Error: MCP authorization is invalid$/);
  }
  assert.throws(() => readRegistryServer(file, "ftp", true), /^Error: MCP endpoint is invalid$/);
});

test("the registry reader accepts TLS, every loopback form and the insecure opt-in from the environment", (t) => {
  const endpoints = {
    tls: "https://mcp.example.test/mcp", v4: "http://127.0.0.2:4100/mcp", v6: "http://[::1]:4100/mcp",
    cleartext: "http://mcp.example.test/mcp",
  };
  const file = registry(t, Object.fromEntries(Object.entries(endpoints).map(([name, url]) =>
    [name, { type: "http", url, headers: { Authorization: bearer } }])));
  restoreEnv(t, "KHEREP_MCP_ALLOW_INSECURE_HTTP");
  delete process.env.KHEREP_MCP_ALLOW_INSECURE_HTTP;
  for (const name of ["tls", "v4", "v6"] as const) {
    assert.deepEqual(readRegistryServer(file, name), { authorization: bearer, endpoint: endpoints[name] });
  }
  assert.throws(() => readRegistryServer(file, "cleartext"), /^Error: MCP endpoint is invalid$/);
  process.env.KHEREP_MCP_ALLOW_INSECURE_HTTP = "1";
  assert.equal(readRegistryServer(file, "cleartext").endpoint, endpoints.cleartext);
});

test("a registry readable by other accounts is refused", { skip: process.platform === "win32" && "POSIX mode bits only" }, (t) => {
  const file = registry(t, { tls: { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: bearer } } });
  fs.chmodSync(file, 0o644);
  assert.throws(() => readRegistryServer(file, "tls"), /^Error: registry file is not private$/);
});

function supergateway(root: string, bin: string): string {
  const packageRoot = path.join(root, "supergateway");
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "supergateway", version: SUPERGATEWAY_VERSION, bin: { supergateway: bin } }));
  const entry = path.join(packageRoot, bin);
  // The synthetic gateway reports the command line the bridge handed it and exits.
  fs.writeFileSync(entry, "process.stdout.write(JSON.stringify(process.argv.slice(1)));\n");
  return entry;
}

function npmAnswers(t: TestContext, answers: Array<Partial<childProcess.SpawnSyncReturns<string>>>): string[][] {
  const calls: string[][] = [];
  const mock = t.mock.method(childProcess, "spawnSync", ((command: string, args: string[]) => {
    calls.push([command, ...args]);
    const answer = answers.shift() ?? assert.fail("unexpected npm lookup");
    return { pid: 0, output: [], stdout: "", stderr: "", status: 0, signal: null, ...answer };
  }) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return calls;
}

test("the npm global root must come from a successful lookup and be absolute", (t) => {
  const root = scratch(t);
  const entry = supergateway(root, "index.mjs");
  const calls = npmAnswers(t, [
    { error: new Error("spawn failed") }, { status: 1 }, { stdout: "relative/root\n" },
    { stdout: `${root}\n` }, { stdout: `${root}\n` },
  ]);
  for (const message of ["npm global root lookup failed", "npm global root lookup failed", "npm global root is invalid"]) {
    assert.throws(() => globalNpmRoot(), new RegExp(`^Error: ${message}$`));
  }
  assert.equal(globalNpmRoot(), root);
  assert.equal(resolveRuntime(), entry);
  const invocation = npmRootInvocation();
  assert.deepEqual(calls, Array(5).fill([invocation.command, ...invocation.args]));
});

// The real npm reports its global root under the prefix the environment names.
function npmRootUnder(prefix: string): string {
  const invocation = npmRootInvocation();
  const result = childProcess.spawnSync(invocation.command, invocation.args, { encoding: "utf8", windowsHide: true,
    env: { ...process.env, npm_config_prefix: prefix } });
  assert.equal(result.status, 0);
  return result.stdout.trim();
}

test("the bridge entry point hands the registry endpoint and header to the pinned gateway", (t) => {
  const root = scratch(t);
  const prefix = path.join(root, "npm-prefix");
  const entry = supergateway(npmRootUnder(prefix), "index.mjs");
  const file = registry(t, { fixture: { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: bearer } } },
    root);
  const run = (env: Record<string, string>) => childProcess.spawnSync(process.execPath, [wrapper], {
    encoding: "utf8", timeout: 60_000, env: { ...process.env, npm_config_prefix: prefix, ...env },
  });

  const bridged = run({ KHEREP_MCP_REGISTRY_FILE: file, KHEREP_MCP_SERVER_NAME: "fixture" });
  assert.equal(bridged.status, 0);
  assert.deepEqual(JSON.parse(bridged.stdout), [entry, "--streamableHttp", "https://mcp.example.test/mcp",
    "--header", `Authorization: ${bearer}`, "--logLevel", "none"]);

  const refused = run({ KHEREP_MCP_REGISTRY_FILE: file, KHEREP_MCP_SERVER_NAME: "absent" });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /^(?:.*\n)*Registry MCP bridge failed safely\n$/);
  assert.doesNotMatch(refused.stderr, /Bearer/);
});
