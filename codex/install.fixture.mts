import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_START, renderObservationHook } from "./install.mts";
import { fixtureModelOptions } from "./lib/model-policy.fixture.mts";
import type { Capabilities } from "./lib/contracts.mts";
import { command } from "./lib/parity-config.mts";

// Some Node releases the engines range admits, 24.1.0 among them, print this
// warning when a child loads a .mts file. Only this exact pair of lines is
// dropped; any other stderr still fails the assertion.
const TYPE_STRIPPING_WARNING = new RegExp("^\\(node:\\d+\\) ExperimentalWarning: Type Stripping is an experimental "
  + "feature and might change at any time\\r?\\n\\(Use `node --trace-warnings \\.\\.\\.` to show where the warning was "
  + "created\\)\\r?\\n", "gm");
export const withoutTypeStrippingWarning = (stderr: string | Buffer): string =>
  String(stderr).replace(TYPE_STRIPPING_WARNING, "");

export const here = import.meta.dirname;
export const CAPABILITIES = JSON.parse(fs.readFileSync(path.join(here, "parity", "capabilities.json"), "utf8")) as Capabilities;
export const FIXTURE_AUTHORIZATION = `Bearer ${"fixture".repeat(8)}`;
export const AGENTS_END = "<!-- kherep:end -->";
export const CONFIG_END = "# <<< Kherep Codex Maestro <<<";

export function renderedObservationHook(workspace: string): string {
  return renderObservationHook(
    fs.readFileSync(path.join(here, "hooks", "observation-turn-completion.mts"), "utf8"),
    workspace,
  );
}

function fixtureMcpServer(root: string, name: string): Record<string, unknown> {
  if (name === "codebase-memory-mcp") {
    return {
      type: "stdio",
      command: path.join(root, "bin", "codebase-memory-mcp"),
      args: [],
    };
  }
  if (name === "n8n") {
    return {
      type: "stdio",
      command: path.join(root, "bin", "n8n-mcp"),
      args: ["--client-secret", FIXTURE_AUTHORIZATION],
      env: { FIXTURE_TOKEN: FIXTURE_AUTHORIZATION },
    };
  }
  // The fall-through shape is static-bearer HTTP: the only source whose secret
  // lives in the registry entry itself, so it is what proves the bridge keeps
  // the header out of config.toml and out of the receipt. Exactly one manifest
  // server has to carry it or the shape stops being exercised at all - it is
  // forge-knowledge because every other name is already load-bearing in another
  // MCP test. Which name wears the shape is fixture data; the shape is not.
  return {
    type: "http",
    url: `https://example.test/${name}`,
    headers: { Authorization: FIXTURE_AUTHORIZATION },
  };
}

function fixtureMcpServers(root: string): Record<string, unknown> {
  return Object.fromEntries(CAPABILITIES.mcpServers.map((name) => [
    name,
    fixtureMcpServer(root, name),
  ]));
}

export function fixture() {
  const tempRoot = process.platform === "win32" ? os.tmpdir() : fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tempRoot, "kherep-codex-install-"));
  const codexHome = path.join(root, "home with spaces", ".codex");
  const claudeConfigDir = path.join(root, "home with spaces", ".claude");
  const claudeRegistryFile = path.join(root, "home with spaces", ".claude.json");
  const workspace = path.join(root, "workspace with spaces ' and $(throw 'expanded')", "Kherep");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(path.dirname(claudeRegistryFile), { recursive: true });
  fs.writeFileSync(
    claudeRegistryFile,
    JSON.stringify({ mcpServers: fixtureMcpServers(root) }),
    { mode: 0o600 },
  );
  const codexCalls: { args: string[]; cwd: string | undefined }[] = [];
  const runCodex = (args: string[], options: { cwd?: string } = {}): string => {
    codexCalls.push({ args, cwd: options.cwd });
    if (args[0] === "--version") return "codex-cli 0.144.6";
    if (args.join(" ") === "plugin marketplace list --json") return '{"marketplaces":[]}';
    return "ok";
  };
  const n8nAuthFile = path.join(root, "operator", "n8n.token");
  const n8nCaFile = path.join(root, "operator", "n8n-ca.pem");
  fs.mkdirSync(path.dirname(n8nAuthFile), { recursive: true });
  fs.writeFileSync(n8nAuthFile, "synthetic auth fixture\n", { mode: 0o600 });
  fs.writeFileSync(n8nCaFile, "synthetic CA fixture\n", { mode: 0o600 });
  const atlassianMcpTokenFile = path.join(root, "operator", "atl-mcp-credential-codex.txt");
  fs.writeFileSync(atlassianMcpTokenFile, `${"a".repeat(48)}\n`, { mode: 0o600 });
  const installOptions = {
    ...fixtureModelOptions(),
    claudeConfigDir, claudeRegistryFile, codexHome,
    workspace, installAtlassianTools: true, atlassianMcpTokenFile,
    nodePath: process.execPath, log: (): void => {},
    resolveRegistryRuntime: () => "fixture", runCodex,
    controlPlaneOutbox: path.join(root, "kherep config", "control-plane", "outbox"),
    mcpCompatibility: {
      operatorBindings: {
        n8n: {
          authentication: "secret-file-bearer" as const,
          authFile: n8nAuthFile,
          endpoint: "https://automation.example.invalid/mcp",
          caFile: n8nCaFile,
        },
      },
    },
  };
  return {
    root, codexCalls, codexHome,
    installOptions, workspace,
  };
}
export function occurrences(text: string, value: string): number {
  return text.split(value).length - 1;
}

// Issue #538. The messaging intent entry as the installer renders it now (adapted) and as
// every installer before wrote it (direct, timeout 10).
export function intentCommands(codexHome: string, outbox: string): { adapted: string; direct: string } {
  const intentHook = path.join(codexHome, "orchestra", "control-plane", "node", "mcp-intent-hook.mts");
  const configRoot = path.dirname(path.dirname(path.resolve(outbox)));
  const adapter = path.join(codexHome, "hooks", "kherep-maestro", "codex-hook-adapter.mts");
  return { adapted: command(process.execPath, adapter, intentHook, "pre-intent", "--config-root", configRoot),
    direct: command(process.execPath, intentHook, "--config-root", configRoot) };
}

// The layout the Codex app writes when it stores hook trust (issue #274): its
// trust tables inside the block, the block's tail behind the end marker.
export const TRUST = "[hooks.state]\n\n[hooks.state.'config.toml:stop:0:0']\ntrusted_hash = \"sha256:fixture\"";
export function splitByTrust(config: string, tailStart = "[[hooks.SessionStart]]"): { config: string; head: string; tail: string } {
  const start = config.indexOf(CONFIG_START) + CONFIG_START.length;
  const end = config.indexOf(CONFIG_END);
  const body = config.slice(start, end);
  const cut = body.lastIndexOf(tailStart);
  const head = body.slice(0, cut).trimEnd();
  const tail = body.slice(cut).trim();
  return {
    config: `${config.slice(0, start)}${head}\n\n${TRUST}\n${CONFIG_END}\n\n${tail}\n${config.slice(end + CONFIG_END.length)}`,
    head, tail,
  };
}

// Without the commandWindows lines, which repeat each command (issue #68), so a
// script name occurs once per hook.
export function renderedHookGroup(config: string, event: string): string {
  return config.split(`[[hooks.${event}]]`)[1]!.split(/\n\[\[hooks\.[A-Za-z]+\]\]/)[0]!
    .replace(/^commandWindows = .*\n/gm, "");
}


export function mcpTable(config: string, name: string): string {
  const start = config.indexOf(`[mcp_servers.${name}]`);
  assert.notEqual(start, -1, `missing MCP table: ${name}`);
  const next = config.indexOf("\n[mcp_servers.", start + 1);
  return config.slice(start, next < 0 ? config.length : next);
}
