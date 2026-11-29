import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { install, parseArgs, type InstallOptions } from "./install.mts";
import { fixtureModelOptions } from "./lib/model-policy.fixture.mts";
import { renderIntercom } from "../bootstrap/render-intercom.mts";
import { launcherCommand } from "../modules/control-plane/node/launcher.mts";

const managed = { status: "managed", maxDepth: 5, maxThreads: 8, concurrencyKey: "max_threads" };

function fixture(t: TestContext, initial?: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-install-capacity-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "codex"), workspace = path.join(root, "workspace");
  const registry = path.join(root, "synthetic-registry.json");
  fs.mkdirSync(home);
  fs.writeFileSync(registry, '{"mcpServers":{}}', { mode: 0o600 });
  const config = path.join(home, "config.toml");
  if (initial !== undefined) fs.writeFileSync(config, initial);
  const receipt = path.join(home, "orchestra", "parity-receipt.json");
  const run = (overrides: InstallOptions = {}) => install({
    ...fixtureModelOptions(), codexHome: home, workspace, homeDir: root,
    registryFile: registry, claudeRegistryFile: registry, claudeConfigDir: path.join(root, "synthetic-claude"),
    controlPlaneOutbox: path.join(root, "outbox"), nodePath: process.execPath, skipPluginRegistration: true,
    installAtlassianTools: false, memoryProvider: { provider: "unconfigured" }, resolveRegistryRuntime: () => ({}),
    runCodex: () => "codex-cli synthetic", log: () => {}, ...overrides,
  });
  return { root, home, workspace, config, receipt, run };
}

function cli(script: string, args: string[]) {
  return spawnSync(process.execPath, [path.join(import.meta.dirname, script), ...args], { encoding: "utf8", timeout: 20_000 });
}

test("the full installer CLI distinguishes mutually exclusive persistent capacity intents", () => {
  assert.deepEqual(parseArgs(["--preserve-agent-limits"]), { preserveAgentLimits: true });
  assert.deepEqual(parseArgs(["--manage-agent-limits"]), { preserveAgentLimits: false });
  assert.throws(() => parseArgs(["--manage-agent-limits", "--preserve-agent-limits"]), /mutually exclusive/);
});

function unwrapCapacity(config: string): string {
  return config.split("\n").filter((line) => !/^# [<>]{3} Kherep Codex Advisor Capacity (?:depth|concurrency) [<>]{3}$/.test(line)).join("\n");
}

test("full install raises limits, records the actual values and backs up the exact config", (t) => {
  const before = '# operator comment\n[agents]\nenabled = false\nmax_depth = 2 # depth\nmax_concurrent_threads_per_session = 4 # threads\n';
  const f = fixture(t, before);
  const result = f.run();
  const expected = { ...managed, concurrencyKey: "max_concurrent_threads_per_session" };
  assert.deepEqual(result.receipt.advisorCapacity, expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.receipt, "utf8")).advisorCapacity, expected);
  const config = fs.readFileSync(f.config, "utf8");
  assert.ok(unwrapCapacity(config).includes(before.replace("2 # depth", "5 # depth").replace("4 # threads", "8 # threads")));
  assert.match(config, /Capacity depth >>>\nmax_depth = 5 # depth\n# <<< Kherep Codex Advisor Capacity depth <<</);
  assert.deepEqual(result.receipt.advisorRuntime, { readOnlyEnforcement: "UNVERIFIED" });
  assert.doesNotMatch(config, /^max_threads\s*=/m);
  assert.equal(fs.readFileSync(path.join(result.backupRoot, "config.toml"), "utf8"), before);
});

test("full install re-reads the latest config and retains a higher operator limit", (t) => {
  const f = fixture(t, "[agents]\nmax_depth=2\nmax_threads=3\n");
  let wroteLatest = false;
  const latest = "[agents]\nmax_depth=7\nmax_threads=12\n";
  const result = f.run({ afterWrite() {
    if (!wroteLatest) { fs.writeFileSync(f.config, latest); wroteLatest = true; }
  } });
  assert.ok(wroteLatest);
  assert.ok(unwrapCapacity(fs.readFileSync(f.config, "utf8")).includes(latest));
  assert.deepEqual(result.receipt.advisorCapacity, { ...managed, maxDepth: 7, maxThreads: 12 });
});

test("full install rejects conflicting settings before opening its transaction", (t) => {
  const before = "[agents]\nmax_threads=8\nmax_concurrent_threads_per_session=8\n";
  const f = fixture(t, before);
  let writes = 0;
  assert.throws(() => f.run({ afterWrite() { writes++; } }), /advisor-capacity-unsupported-config/);
  assert.equal(writes, 0);
  assert.equal(fs.readFileSync(f.config, "utf8"), before);
  assert.equal(fs.existsSync(path.join(f.home, "backups")), false);
});

for (const before of ["[agents]\nmax_threads=2 # preserve\n", undefined]) {
  test("late failure restores " + (before ? "the exact original config" : "config absence"), (t) => {
    const f = fixture(t, before);
    let reached = false;
    assert.throws(() => f.run({ afterWrite() {
      if (!fs.existsSync(f.receipt)) return;
      assert.deepEqual(JSON.parse(fs.readFileSync(f.receipt, "utf8")).advisorCapacity, managed);
      assert.match(fs.readFileSync(f.config, "utf8"), /max_threads\s*=\s*8/);
      reached = true;
      throw new Error("synthetic late capacity failure");
    } }), /synthetic late capacity failure/);
    assert.ok(reached);
    assert.equal(fs.existsSync(f.receipt), false);
    if (before === undefined) assert.equal(fs.existsSync(f.config), false);
    else assert.equal(fs.readFileSync(f.config, "utf8"), before);
  });
}

test("full installer records opt-out without changing the operator's supplied agents form", (t) => {
  const before = "agents = { enabled = false, max_depth = 2 }\n";
  const f = fixture(t, before);
  assert.deepEqual(f.run({ preserveAgentLimits: true }).receipt.advisorCapacity, { status: "opted-out" });
  assert.ok(fs.readFileSync(f.config, "utf8").includes(before));
});

test("targeted command checks append capacity evidence only on explicit opt-in and never write it", (t) => {
  const f = fixture(t);
  f.run();
  const binding = { configRoot: path.join(f.root, "synthetic-node"), exampleTarget: "fixture/session" };
  const routing = path.join(f.home, "orchestra", "ROUTING.md");
  const source = fs.readFileSync(path.join(import.meta.dirname, "ROUTING.md"), "utf8");
  const routedText = renderIntercom(source, { command: launcherCommand(binding.configRoot, process.platform), exampleTarget: binding.exampleTarget });
  fs.writeFileSync(routing, routedText);
  const observationArgs = ["--check", "--codex-home", f.home, "--workspace", f.workspace];
  const routingArgs = ["check", "--codex-home", f.home, "--config-root", binding.configRoot, "--example-target", binding.exampleTarget];

  for (const [script, args] of [["install-routing.mts", routingArgs], ["install-observations.mts", observationArgs]] as const) {
    const normal = cli(script, args);
    assert.equal(normal.status, 0, normal.stderr);
    assert.equal(Object.hasOwn(JSON.parse(normal.stdout), "advisorCapacity"), false);
    const checked = cli(script, [...args, "--check-advisor-capacity"]);
    assert.equal(checked.status, 0, checked.stderr);
    assert.deepEqual(JSON.parse(checked.stdout).advisorCapacity, managed);
  }
  fs.writeFileSync(f.config, fs.readFileSync(f.config, "utf8").replace("max_threads = 8", "max_threads = 4"));
  const files = [f.config, f.receipt, routing];
  const before = files.map((file) => ({ bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs }));
  for (const [script, args] of [["install-routing.mts", routingArgs], ["install-observations.mts", observationArgs]] as const) {
    const result = cli(script, [...args, "--check-advisor-capacity"]);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).advisorCapacity, { status: "drift", reason: "limits-mismatch" });
  }
  assert.deepEqual(files.map((file) => ({ bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs })), before);
  assert.equal(cli("install-routing.mts", ["apply", ...routingArgs.slice(1), "--check-advisor-capacity"]).status, 1);
  assert.equal(cli("install-observations.mts", [...observationArgs.slice(1), "--check-advisor-capacity"]).status, 1);
});

test("full reinstall preserves a valid prior opt-out until explicit re-opt-in", (t) => {
  const before = "[agents]\nenabled = false\nmax_depth=2\nmax_threads=4\n";
  const f = fixture(t, before);
  assert.deepEqual(f.run({ preserveAgentLimits: true }).receipt.advisorCapacity, { status: "opted-out" });
  assert.deepEqual(f.run().receipt.advisorCapacity, { status: "opted-out" });
  assert.ok(fs.readFileSync(f.config, "utf8").includes(before));
  assert.deepEqual(f.run({ preserveAgentLimits: false }).receipt.advisorCapacity, managed);
  const config = fs.readFileSync(f.config, "utf8");
  assert.match(config, /^# >>> Kherep Codex Advisor Capacity depth >>>$/m);
  assert.match(config, /^enabled = false$/m);
});

test("full installer keeps the BOM and schema at the true first line, and model settings at the top", (t) => {
  const prefix = "\ufeff#:schema https://example.invalid/codex.schema.json\nmodel = 'synthetic'\n";
  const f = fixture(t, prefix + "\n[operator]\nkeep = true\n");
  const first = f.run();
  assert.deepEqual(first.receipt.advisorCapacity, managed);
  const installed = fs.readFileSync(f.config, "utf8");
  assert.ok(installed.startsWith(prefix));
  assert.match(installed, /# >>> Kherep Codex Maestro >>>[\s\S]*\[agents\][\s\S]*# Managed Kherep Codex Maestro parity projection\./);
  assert.doesNotMatch(installed, /^agents\./m);
  const raised = installed.replace("max_depth = 5", "max_depth = +9").replace("max_threads = 8", "max_threads = 0x10");
  fs.writeFileSync(f.config, raised);
  const second = f.run();
  assert.deepEqual(second.receipt.advisorCapacity, { ...managed, maxDepth: 9, maxThreads: 16 });
  assert.equal(fs.readFileSync(f.config, "utf8"), raised);
});

test("approval re-anchoring retains raised capacity bytes and refuses an unowned extra scalar", (t) => {
  const prefix = "\ufeff#:schema https://example.invalid/codex.schema.json\r\nmodel = 'synthetic'\r\n";
  const f = fixture(t, prefix);
  f.run();
  const config = fs.readFileSync(f.config, "utf8");
  const raised = config.replace("max_depth = 5", "max_depth = +12 # keep depth")
    .replace("max_threads = 8", "max_concurrent_threads_per_session = 0x10 # keep alias");
  const end = "# <<< Kherep Codex Maestro <<<";
  const approval = "[mcp_servers.kherep_observations.tools.publish_observations]\napproval_mode = \"approve\"";
  const interleave = (source: string) => source.replace(end, approval + "\n" + end);
  fs.writeFileSync(f.config, interleave(raised));
  const first = f.run();
  const lifted = fs.readFileSync(f.config, "utf8");
  assert.deepEqual(first.receipt.advisorCapacity, { ...managed, maxDepth: 12, maxThreads: 16, concurrencyKey: "max_concurrent_threads_per_session" });
  assert.ok(lifted.startsWith(prefix));
  assert.match(lifted, /max_depth = \+12 # keep depth\r\n/);
  assert.match(lifted, /max_concurrent_threads_per_session = 0x10 # keep alias\r\n/);
  assert.ok(lifted.slice(lifted.indexOf(end)).includes(approval));
  f.run();
  assert.equal(fs.readFileSync(f.config, "utf8"), lifted);

  const withOperator = raised.replace("[agents]\r\n", "[agents]\r\nenabled = false # operator\r\n");
  fs.writeFileSync(f.config, withOperator);
  f.run();
  assert.equal(fs.readFileSync(f.config, "utf8"), withOperator);
  const ambiguous = interleave(withOperator);
  fs.writeFileSync(f.config, ambiguous);
  let writes = 0;
  assert.throws(() => f.run({ afterWrite() { writes++; } }), /unmatched MCP tables/);
  assert.equal(writes, 0);
  assert.equal(fs.readFileSync(f.config, "utf8"), ambiguous);
});

test("unknown capacity intent refuses implicit writes and permits explicit preserve or manage", (t) => {
  const before = "[agents]\nmax_depth=2\nmax_threads=4\n";
  const f = fixture(t, before);
  f.run({ preserveAgentLimits: true });
  const priorConfig = fs.readFileSync(f.config, "utf8");
  const malformed = "{ synthetic broken receipt";
  fs.writeFileSync(f.receipt, malformed);
  let writes = 0;
  assert.throws(() => f.run({ afterWrite() { writes++; } }), /advisor-capacity-intent-unavailable/);
  assert.equal(writes, 0);
  assert.equal(fs.readFileSync(f.config, "utf8"), priorConfig);
  assert.equal(fs.readFileSync(f.receipt, "utf8"), malformed);
  assert.deepEqual(f.run({ preserveAgentLimits: true }).receipt.advisorCapacity, { status: "opted-out" });
  fs.writeFileSync(f.receipt, malformed);
  assert.deepEqual(f.run({ preserveAgentLimits: false }).receipt.advisorCapacity, managed);
});

test("full installer verifies capacity when the explicitly selected home is a link", (t) => {
  const f = fixture(t, "[agents]\nmax_depth=4\nmax_threads=7\n");
  const link = path.join(f.root, "codex-link");
  fs.symlinkSync(f.home, link, process.platform === "win32" ? "junction" : "dir");
  const result = f.run({ codexHome: link });
  assert.deepEqual(result.receipt.advisorCapacity, managed);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.receipt, "utf8")).advisorCapacity, managed);
  assert.match(fs.readFileSync(f.config, "utf8"), /^# >>> Kherep Codex Advisor Capacity depth >>>\nmax_depth=5$/m);
});
