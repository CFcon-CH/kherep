import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  AGENTS_START, CONFIG_START, ATLASSIAN_MCP_SERVER, LOCAL_PLUGIN_ID, install, parseArgs, renderObservationHook, resolveWorkspace,
} from "./install.mts";
import { legacyForm } from "./lib/legacy-control-plane-form.mts";
import { beforeRecall } from "./lib/kb-recall-projection.fixture.mts";
import { command, hookGroup } from "./lib/parity-config.mts";
import { retiredCentralBrainRender } from "./lib/retired-central-brain.mts";
import { withoutRetiredTable, withRetiredCentralBrain } from "./lib/retired-central-brain-fixture.mts";
import {
  here, CAPABILITIES, AGENTS_END, CONFIG_END, fixture, occurrences, intentCommands, TRUST, splitByTrust, renderedHookGroup,
} from "./install.fixture.mts";

const POST_EDIT_MATCHER = "Edit|Write|MultiEdit|apply_patch|functions\\.exec";

test("renders exactly one observation workspace sentinel and fails closed otherwise", () => {
  const workspace = path.join("C:", "selected workspace with spaces", "Kherep");
  const marker = 'const SELECTED_WORKSPACE = "__KHEREP_SELECTED_WORKSPACE__";';
  const source = fs.readFileSync(
    path.join(here, "hooks", "observation-turn-completion.mts"),
    "utf8",
  );
  const rendered = renderObservationHook(source, workspace);

  assert.equal(rendered.includes(marker), false);
  assert.ok(rendered.includes(`const SELECTED_WORKSPACE = ${JSON.stringify(workspace)};`));
  assert.throws(() => renderObservationHook(source.replace(marker, ""), workspace), /sentinel/i);
  assert.throws(() => renderObservationHook(`${source}\n${marker}\n`, workspace), /sentinel/i);
});

// OP-1138. A config written before the nudge rename names the four shared
// Claude hooks .js. The legacy fixtures below are derived from the CURRENT
// projection, so they have to undo that rename too - otherwise they describe a
// block that never existed on any disk, and the installer is right to refuse it.
const legacyNudgeNames = (config: string): string =>
  ["manifest-watch", "loc-watch", "umlaut-translit-watch", "simplify-nudge"]
    .reduce((text, name) => text.replaceAll(`${name}.mts`, `${name}.js`), config);

test("projects the Codex root orchestration boundary into routing and Maestro instructions", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  install(installOptions);
  const agents = fs.readFileSync(path.join(codexHome, "AGENTS.md"), "utf8");
  const maestro = agents.slice(agents.indexOf(AGENTS_START), agents.indexOf(AGENTS_END));
  const routing = fs.readFileSync(path.join(codexHome, "orchestra", "ROUTING.md"), "utf8");
  for (const [name, text] of [["routing", routing], ["Maestro", maestro]]) {
    for (const rule of [
      /root.*orchestrator, not.*execution worker/i,
      /implementation, detailed investigations.*builds, long functional suites and native platform tests.*subagents/is,
      /short.*(?:routing|evidence).*read/is,
      /no long synchronous waits/i,
      /close the main turn/i,
      /retrievable.*(?:result|receipt)/i,
      /failure handling.*pickup/i,
      /(?:completion|input) events.*explicit pickup point/is,
      /(?:unknown|unverified).*runtime support.*UNKNOWN/is,
      /artifact identity/i,
      /privacy.*authority/i,
    ]) assert.match(text, rule, `${name} retains ${rule}`);
  }
  assert.match(routing, /Shipped Codex role defaults are versioned in `codex\/parity\/model-policy\.toml`/);
  assert.match(routing, /They are\s+defaults, not pins/);
  assert.doesNotMatch(routing, /Maestro.*runs proportional checks/);
});

// Issue #376. Every block before this guard lacks its entry, the last one of
// the Agent, web and MCP PreToolUse group.
function withoutAtlassianDestructiveGuard(config: string, hookDir: string): string {
  const guard = command(process.execPath, path.join(hookDir, "atlassian-destructive-guard.mts"), "--runtime", "codex");
  const entry = hookGroup("PreToolUse", "", [{ command: guard, commandWindows: `& ${guard}` }])
    .slice("[[hooks.PreToolUse]]".length);
  assert.equal(config.split(entry).length, 2, "the current destructive guard entry must be present exactly once");
  return config.replace(entry, "");
}

function beforePostEditDispatcher(config: string, hookDir: string): string {
  config = beforeShellDispatcher(config, hookDir);
  const dispatcherCommand = command(process.execPath, path.join(hookDir, "codex-post-edit-checks.mts"));
  const dispatcherGroup = hookGroup("PostToolUse", POST_EDIT_MATCHER, [{
    command: dispatcherCommand, commandWindows: `& ${dispatcherCommand}`,
  }]);
  const predecessorHooks = ["manifest-watch", "loc-watch", "umlaut-translit-watch", "simplify-nudge"]
    .map((name) => {
      const rendered = command(process.execPath, path.join(hookDir, "codex-hook-adapter.mts"),
        path.join(hookDir, `${name}.mts`), "post");
      return { command: rendered, commandWindows: `& ${rendered}` };
    });
  const predecessor = config.replace(dispatcherGroup, hookGroup("PostToolUse", POST_EDIT_MATCHER, predecessorHooks));
  assert.notEqual(predecessor, config, "the current dispatcher group must be present exactly");
  return withoutAtlassianDestructiveGuard(predecessor, hookDir).replace(/\n\n\[\[hooks\.PostToolUse\]\]\nmatcher = "\.\*"\n\n\[\[hooks\.PostToolUse\.hooks\]\]\ntype = "command"\ncommand = .*deliver-hook\.mts.*\n(?:commandWindows = .*\n)?timeout = 10(?=\n)/, "");
}

// Issue #507, part 4. The three guards that ran directly until then, as every
// earlier installer wrote them: command and commandWindows of each, in place.
// Historical fixtures predate the explicit workspace argument.
function withoutContextWorkspace(config: string): string {
  return config.replace(/^(command(?:Windows)? = )(.+)$/gm, (line, prefix: string, raw: string) => {
    const cmd = JSON.parse(raw) as string;
    return cmd.includes('kherep-maestro-context.mts')
      ? prefix + JSON.stringify(cmd.replace(/ "--workspace-b64" "[A-Za-z0-9_-]+"/g, '')) : line;
  });
}

function beforeAdaptedDirectGuards(config: string, hookDir: string): string {
  config = withoutContextWorkspace(beforeRecall(config, process.execPath, hookDir));
  const adapter = path.join(hookDir, "codex-hook-adapter.mts");
  for (const [script, args] of [["atlassian-destructive-guard.mts", ["--runtime", "codex"]],
    ["codex-dispatch-contract-guard.mts", []], ["playwright-file-guard.mts", []]] as const) {
    const adapted = JSON.stringify(command(process.execPath, adapter, path.join(hookDir, script), "pre", ...args)).slice(1, -1);
    const direct = JSON.stringify(command(process.execPath, path.join(hookDir, script), ...args)).slice(1, -1);
    assert.ok(occurrences(config, `command = "${adapted}"`) === 1, `the adapted ${script} entry must be present exactly once`);
    config = config.replaceAll(adapted, direct);
  }
  return config;
}

function beforeAdaptedIntentHook(config: string, codexHome: string, outbox: string): string {
  config = withoutContextWorkspace(beforeRecall(config, process.execPath, path.join(codexHome, "hooks", "kherep-maestro")));
  // The pre-adapter installer also predates the self-assignment matcher.
  config = config.replace("sessions|send|inbox|reply|status|assign_self)", "sessions|send|inbox|reply|status)");
  const { adapted, direct } = intentCommands(codexHome, outbox);
  const entry = (value: string, timeout: number): string =>
    `command = ${JSON.stringify(value)}\ncommandWindows = ${JSON.stringify(`& ${value}`)}\ntimeout = ${timeout}\n`;
  assert.equal(occurrences(config, entry(adapted, 15)), 1, "the adapted intent entry must be present exactly once");
  return config.replace(entry(adapted, 15), entry(direct, 10));
}

// Reconstruct the exact pre-#386 group before deriving older fixtures. Every
// installer before issue #503 wrote this checkout into the Control Plane hooks.
function beforeShellDispatcher(config: string, hookDir: string): string {
  config = legacyForm(beforeAdaptedDirectGuards(config, hookDir), path.resolve(here, ".."));
  const attribution = path.resolve(here, "..", "modules", "control-plane", "node", "attribution-hook.mts");
  const current = command(process.execPath, path.join(hookDir, "codex-shell-checks.mts"), attribution, "--runtime", "codex");
  const matcher = "Bash|shell_command|exec_command|functions\\.exec";
  const currentGroup = hookGroup("PreToolUse", matcher, [{ command: current, commandWindows: `& ${current}`, timeout: 40 }]);
  const guards = [["commit-guard", "pre"], ["deploy-guard", "pre-no-transcript"], ["main-checkout-guard", "pre"]]
    .map(([name, phase]) => {
      const cmd = command(process.execPath, path.join(hookDir, "codex-hook-adapter.mts"), path.join(hookDir, `${name}.mts`), phase!);
      return { command: cmd, commandWindows: `& ${cmd}` };
    });
  const attr = command(process.execPath, attribution, "--runtime", "codex");
  const previous = hookGroup("PreToolUse", matcher, [...guards, { command: attr, commandWindows: `& ${attr}` }]);
  assert.ok(config.includes(currentGroup));
  return config.replace(currentGroup, previous);
}

// Issues #397 and #503. The Control Plane hooks of a block an install from a
// source pin wrote before issue #503 name that pin.
function fromSourcePin(config: string, pin: string): string {
  assert.ok(config.includes("codex-control-plane-hook.mts"));
  return legacyForm(config, pin);
}

test("upgrades a block written from another source pin, also when the Codex app split it", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const current = fs.readFileSync(install(installOptions).targets.config, "utf8");
  const pin = path.join(codexHome, "orchestra", "source-pins", "0123456789abcdef0123456789abcdef01234567");
  const configTarget = path.join(codexHome, "config.toml");
  const escaped = (value: string): string => JSON.stringify(value).slice(1, -1);
  const pinned = escaped(path.join(pin, "modules"));
  // The issue's Node variant: the earlier install also ran another Node executable.
  const previousNode = path.join(root, "previous node", path.basename(process.execPath));
  const fromNode = (text: string): string => text.replaceAll(escaped(process.execPath), escaped(previousNode));
  fs.writeFileSync(configTarget, splitByTrust(current).config);
  const sameCheckout = fs.readFileSync(install(installOptions).targets.config, "utf8");

  for (const earlier of [(text: string) => fromSourcePin(text, pin), (text: string) => fromNode(fromSourcePin(text, pin))]) {
    fs.writeFileSync(configTarget, earlier(current));
    assert.equal(fs.readFileSync(install(installOptions).targets.config, "utf8"), current);

    const split = splitByTrust(earlier(current));
    assert.ok(split.head.includes(pinned) && split.tail.includes(pinned), "both parts name the earlier pin");
    fs.writeFileSync(configTarget, split.config);
    const upgraded = fs.readFileSync(install(installOptions).targets.config, "utf8");
    const block = upgraded.slice(upgraded.indexOf(CONFIG_START), upgraded.indexOf(CONFIG_END));
    assert.equal(block.includes(pinned) || block.includes(escaped(previousNode)), false);
    assert.ok(upgraded.slice(upgraded.indexOf(CONFIG_END)).includes(TRUST), "the trust tables stay");
    assert.equal(fs.readFileSync(install(installOptions).targets.config, "utf8"), upgraded, "a reinstall is idempotent");
    // A split block from the earlier pin ends exactly as the same split block
    // from this checkout does. The tables the re-anchor leaves behind the end
    // marker are kept as written, so this holds for the pin alone.
    if (!split.config.includes(escaped(previousNode))) assert.equal(upgraded, sameCheckout);
  }
});

test("refuses a block from another source pin that also carries an operator edit", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const current = fs.readFileSync(install(installOptions).targets.config, "utf8");
  const pin = path.join(codexHome, "orchestra", "source-pins", "0123456789abcdef0123456789abcdef01234567");
  const edit = (text: string): string => text.replace(/^timeout = (\d+)$/m, (_, seconds) => `timeout = ${Number(seconds) + 1}`);
  for (const config of [edit(fromSourcePin(current, pin)), edit(splitByTrust(fromSourcePin(current, pin)).config)]) {
    fs.writeFileSync(path.join(codexHome, "config.toml"), config);
    assert.throws(() => install(installOptions), /without an exact known managed fragment/);
    assert.equal(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"), config, "nothing is written");
  }
});

test("installs native Codex research hooks and every local dependency idempotently", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = install(installOptions);
  const hookDir = path.join(codexHome, "hooks", "kherep-maestro");
  const projected = new Map([
    ["codex-research-first.mts", "research-first.mts"],
    ["codex-research-stop.mts", "research-stop.mts"],
    ["research-common.mts", "research-common.mts"],
    ["research-exec-parser.mts", "research-exec-parser.mts"],
    ["research-transcript.mts", "research-transcript.mts"],
    ["kb-recall.mts", "kb-recall.mts"],
    ["kb-recall-evidence.mts", "kb-recall-evidence.mts"],
    ["kb-recall-cache.mts", "kb-recall-cache.mts"],
    ["kb-recall-dispatch.mts", "kb-recall-dispatch.mts"],
    ["privacy-boundary-policy.mts", "privacy-boundary-policy.mts"],
  ]);
  for (const [target, source] of projected) {
    assert.equal(fs.readFileSync(path.join(hookDir, target), "utf8"),
      fs.readFileSync(path.join(import.meta.dirname, "hooks", source), "utf8"), target);
  }
  const receipt = JSON.parse(fs.readFileSync(path.join(codexHome, "orchestra", "parity-receipt.json"), "utf8"));
  assert.equal(receipt.recall.rankingCache, 1);
  const config = fs.readFileSync(first.targets.config, "utf8");
  assert.match(renderedHookGroup(config, "UserPromptSubmit"), /codex-research-first\.mts/);
  assert.match(renderedHookGroup(config, "Stop"), /codex-research-stop\.mts/);
  assert.equal(fs.readFileSync(install(installOptions).targets.config, "utf8"), config);
});

test("installs the post-edit dispatcher and safely upgrades its exact four-hook predecessor", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = install(installOptions);
  const hookDir = path.join(codexHome, "hooks", "kherep-maestro");
  const sources = new Map([
    ["codex-post-edit-checks.mts", path.join(here, "hooks", "post-edit-checks.mts")],
    ["post-edit-tool-calls.mts", path.join(here, "hooks", "post-edit-tool-calls.mts")],
    ["codex-hook-adapter.mts", path.join(here, "hooks", "hook-adapter.mts")],
    ["hook-adapter.mts", path.join(here, "hooks", "hook-adapter.mts")],
    ["hook-adapter-payload.mts", path.join(here, "hooks", "hook-adapter-payload.mts")],
    ["hook-adapter-verdict.mts", path.join(here, "hooks", "hook-adapter-verdict.mts")],
    ["hook-adapter-run.mts", path.join(here, "hooks", "hook-adapter-run.mts")],
    ["research-exec-parser.mts", path.join(here, "hooks", "research-exec-parser.mts")],
    ["denied-calls.mts", path.join(here, "..", "claude", "hooks", "denied-calls.mts")], // issue #504
    ...["manifest-watch", "loc-watch", "umlaut-translit-watch", "simplify-nudge"]
      .map((name) => [`${name}.mts`, path.join(here, "..", "claude", "hooks", `${name}.mts`)] as const),
  ]);
  for (const [target, source] of sources) {
    assert.equal(fs.readFileSync(path.join(hookDir, target), "utf8"), fs.readFileSync(source, "utf8"), target);
  }
  const installedDispatcher = path.join(hookDir, "codex-post-edit-checks.mts");
  const probe = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", installedDispatcher], {
    cwd: root,
    input: JSON.stringify({ tool_name: "functions.exec",
      tool_input: 'await tools.mcp__codebase_memory_mcp__search_graph({query:"hooks"});' }),
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(probe.status, 0, `${installedDispatcher}\n${probe.stderr}`);
  assert.equal(probe.stdout, "", "a fresh installed read-only dispatch stays silent");

  const current = fs.readFileSync(first.targets.config, "utf8");
  const dispatcherCommand = command(process.execPath, path.join(hookDir, "codex-post-edit-checks.mts"));
  const dispatcherGroup = hookGroup("PostToolUse", POST_EDIT_MATCHER, [{
    command: dispatcherCommand, commandWindows: `& ${dispatcherCommand}`,
  }]);
  assert.ok(current.includes(dispatcherGroup));
  assert.equal(fs.readFileSync(install(installOptions).targets.config, "utf8"), current);

  const predecessorHooks = ["manifest-watch", "loc-watch", "umlaut-translit-watch", "simplify-nudge"]
    .map((name) => {
      const rendered = command(
        process.execPath,
        path.join(hookDir, "codex-hook-adapter.mts"),
        path.join(hookDir, `${name}.mts`),
        "post",
      );
      return { command: rendered, commandWindows: `& ${rendered}` };
    });
  const predecessorGroup = hookGroup("PostToolUse", POST_EDIT_MATCHER, predecessorHooks);
  const predecessor = beforePostEditDispatcher(current, hookDir);
  assert.notEqual(predecessor, current);
  const insideTrust = [
    "[hooks.state]",
    "[hooks.state.'config.toml:post_tool_use:0:0']",
    'trusted_hash = "sha256:old-0"',
    "[hooks.state.'config.toml:post_tool_use:0:3']",
    'trusted_hash = "sha256:old-3"',
  ].join("\n");
  const outside = [
    "[hooks.state.'operator.toml:post_tool_use:1:0']",
    'trusted_hash = "sha256:attribution"',
    "[[hooks.PostToolUse]]",
    'matcher = "custom"',
    "[[hooks.PostToolUse.hooks]]",
    'type = "command"',
    'command = "keep-custom"',
    "timeout = 19",
  ].join("\n");
  fs.writeFileSync(first.targets.config,
    `${outside}\n` + predecessor.replace(CONFIG_END, `${insideTrust}\n${CONFIG_END}`));
  const upgraded = install(installOptions);
  const upgradedConfig = fs.readFileSync(upgraded.targets.config, "utf8");
  assert.ok(upgradedConfig.includes(dispatcherGroup));
  assert.ok(upgradedConfig.includes(insideTrust));
  assert.ok(upgradedConfig.includes(outside));
  assert.equal(fs.readFileSync(install(installOptions).targets.config, "utf8"), upgradedConfig);

  const drifted = predecessor.replace(predecessorGroup, predecessorGroup.replace("timeout = 10", "timeout = 11"));
  fs.writeFileSync(first.targets.config, drifted);
  assert.throws(() => install(installOptions), /without an exact known managed fragment/);
});

// Issue #275. The integrity hook is installed byte-identical, wired once as the
// last entry of the Maestro SessionStart group, and every file it may restore
// maps to a versioned source with exactly the installed bytes.
test("installs the Codex hook-integrity hook last in its SessionStart group with a source for every hook file", async (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = fs.readFileSync(install(installOptions).targets.config, "utf8");
  const hookDir = path.join(codexHome, "hooks", "kherep-maestro");
  assert.equal(fs.readFileSync(path.join(hookDir, "codex-hook-integrity.mts"), "utf8"),
    fs.readFileSync(path.join(here, "hooks", "hook-integrity.mts"), "utf8"));
  const maestro = renderedHookGroup(config, "SessionStart");
  assert.equal(occurrences(config.replace(/^commandWindows = .*\n/gm, ""), "codex-hook-integrity.mts"), 1);
  assert.match(maestro.split("[[hooks.SessionStart.hooks]]").at(-1)!, /codex-hook-integrity\.mts[\s\S]*timeout = 30/);
  const { sourceOf } = await import("./hooks/hook-integrity-sources.mts");
  const installed = [
    "kherep-maestro-context.mts",
    ...fs.readdirSync(hookDir, { recursive: true, encoding: "utf8" })
      .filter((rel) => /\.(?:mts|js)$/.test(rel)).map((rel) => `kherep-maestro/${rel.replace(/\\/g, "/")}`),
  ];
  for (const rel of installed) {
    const source = sourceOf(rel);
    if ("hint" in source) {
      assert.match(rel, /codex-observation-(?:stop|turn-completion)\.mts$/, `${rel} has no versioned source`);
      continue;
    }
    assert.equal(fs.readFileSync(path.join(codexHome, "hooks", rel), "utf8"),
      fs.readFileSync(path.join(here, "..", source.from), "utf8"), `${rel} <- ${source.from}`);
  }
});

// OP-1429. The Mac state before the retirement: a persisted Central Brain
// selection and the managed block an older installer rendered from it.
function macShapedCentralBrain(root: string, codexHome: string, config: string) {
  const selection = { provider: "central-brain", mcpCli: path.join(root, "brain", "mcp.mjs"),
    profile: path.join(root, "operator", "codex-profile.json"),
    nativeHooks: { contextCli: path.join(root, "brain", "native-context.js"),
      captureCli: path.join(root, "brain", "native-capture.mjs") } };
  const selectionFile = path.join(codexHome, "orchestra", "memory-provider.json");
  fs.writeFileSync(selectionFile, `${JSON.stringify(selection, null, 2)}\n`);
  const retired = retiredCentralBrainRender(
    { mcpCli: selection.mcpCli, profile: selection.profile, nativeHooks: selection.nativeHooks }, process.execPath);
  const predecessor = beforePostEditDispatcher(config, path.join(codexHome, "hooks", "kherep-maestro"));
  // The Central Brain table preceded every plugin table, the Atlassian one first.
  const block = withRetiredCentralBrain(predecessor, retired, process.execPath,
    [ATLASSIAN_MCP_SERVER, ...Object.keys(CAPABILITIES.pluginMcpServers || {})]);
  return { selection, selectionFile, block, retired };
}

test("a Mac-shaped Central Brain installation is retired on reinstall and kept in the backup", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = install(installOptions);
  const custom = '\n[[hooks.SessionStart]]\nmatcher = "custom"\n[[hooks.SessionStart.hooks]]\ncommand = "keep-hook"\n';
  const { selection, selectionFile, block } = macShapedCentralBrain(root, codexHome,
    fs.readFileSync(first.targets.config, "utf8"));
  const mac = `notify = ["personal-notify"]\n${block}${custom}`;
  fs.writeFileSync(first.targets.config, mac);
  assert.match(mac, /\[mcp_servers\.central-brain\]/);
  assert.equal(occurrences(mac, "native-context.js"), 2);
  assert.equal(occurrences(mac, "native-capture.mjs"), 2);

  const retired = install(installOptions);
  const config = fs.readFileSync(retired.targets.config, "utf8");
  assert.doesNotMatch(config, /central-brain|native-context|native-capture|hooks\.SessionEnd/);
  assert.ok(config.endsWith(custom));
  assert.match(config, /^notify = \["personal-notify"\]$/m);
  assert.equal(retired.receipt.memoryProvider, "unconfigured");
  assert.equal(Reflect.get(retired.receipt, "retiredMemoryProvider"), "central-brain");
  assert.deepEqual(JSON.parse(fs.readFileSync(selectionFile, "utf8")), { provider: "unconfigured" });
  assert.equal(fs.readFileSync(path.join(retired.backupRoot, "config.toml"), "utf8"), mac);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(retired.backupRoot, "orchestra", "memory-provider.json"), "utf8")),
    selection);
  assert.equal(fs.existsSync(selection.profile), false, "the referenced profile is never read or created");

  const repeated = install(installOptions);
  assert.equal(fs.readFileSync(repeated.targets.config, "utf8"), config);
  assert.equal(Reflect.get(repeated.receipt, "retiredMemoryProvider"), undefined);
});

// The Mac as measured: the block without the MCP table, the table further down
// the file and a Codex trust entry for the old checkout.
for (const extra of ["", '\nenv = { SYNTHETIC = "1" }']) {
  test(`a Central Brain MCP table outside the block is ${extra ? "retained" : "removed"} on reinstall`, (t) => {
    const { root, codexHome, installOptions } = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const first = install(installOptions);
    const current = fs.readFileSync(first.targets.config, "utf8");
    const { block, retired } = macShapedCentralBrain(root, codexHome, current);
    const moved = withoutRetiredTable(block, retired);
    const trust = `\n[projects.${JSON.stringify(path.join(root, "Workspaces", "central-brain"))}]\ntrust_level = "trusted"\n`;
    const mac = `${moved.block}\n${moved.table}${extra}\n${trust}`;
    fs.writeFileSync(first.targets.config, mac);

    const result = install(installOptions);
    const config = fs.readFileSync(result.targets.config, "utf8");
    assert.equal(fs.readFileSync(path.join(result.backupRoot, "config.toml"), "utf8"), mac);
    assert.ok(config.includes(trust), "the operator trust entry stays");
    assert.doesNotMatch(config, /native-context|native-capture|hooks\.SessionEnd/);
    assert.equal(config.includes(`${moved.table}${extra}\n`), Boolean(extra));
    assert.deepEqual(result.receipt.retiredMcpServers.find((entry) => entry.name === "central-brain"),
      { name: "central-brain", status: extra ? "retained-for-review" : "removed" });
    if (!extra) assert.equal(config, current + trust, "only the table goes; its leading blank line stays");
  });
}

test("an explicit Central Brain selection is refused before anything is written", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const memoryProvider = { provider: "central-brain", mcpCli: path.join(root, "mcp.mjs"),
    profile: path.join(root, "profile.json") };
  assert.throws(() => install({ ...installOptions, memoryProvider }), /Central Brain memory provider is retired/);
  assert.deepEqual(fs.readdirSync(codexHome), []);
  fs.mkdirSync(path.join(codexHome, "orchestra"));
  fs.writeFileSync(path.join(codexHome, "orchestra", "memory-provider.json"), '{"provider":"typo"}');
  assert.throws(() => install(installOptions), /Memory provider selection is invalid/);
});

test("parses an explicit memory selection config without reading a native profile", () => {
  assert.deepEqual(parseArgs(["--memory-provider-config", "/operator/selection.json"]), {
    memoryProviderConfig: "/operator/selection.json",
  });
});

test("parses only an explicit messaging client opt-in", () => {
  assert.deepEqual(parseArgs(["--enable-messaging-client"]), { messagingClient: true });
  assert.equal(parseArgs([]).messagingClient, undefined);
});

function pluginTable(config: string, id: string): string {
  const start = config.indexOf(`[plugins.${JSON.stringify(id)}]`);
  assert.notEqual(start, -1, `missing plugin table: ${id}`);
  const next = config.slice(start + 1).search(/\r?\n\s*\[/);
  return config.slice(start, next < 0 ? config.length : start + 1 + next);
}
test("Windows entrypoint delegates to the shared Node installer", () => {
  const entrypoint = fs.readFileSync(path.join(here, "install.ps1"), "utf8");
  assert.match(entrypoint, /Join-Path \$PSScriptRoot "install\.mts"/);
  assert.match(entrypoint, /"--codex-home"/);
  assert.match(entrypoint, /"--claude-config-dir"/);
  assert.match(entrypoint, /"--mcp-registry"/);
  assert.match(entrypoint, /"--workspace"/);
  assert.match(entrypoint, /"--enable-messaging-client"/);
  assert.match(entrypoint, /if \(\$PreserveAgentLimits\) \{ \$arguments \+= "--preserve-agent-limits" \}/);
  assert.match(entrypoint, /if \(\$ManageAgentLimits\) \{ \$arguments \+= "--manage-agent-limits" \}/);
  assert.match(entrypoint, /\$PreserveAgentLimits -and \$ManageAgentLimits/);
  assert.doesNotMatch(entrypoint, /Set-MarkedBlock/);
});
test("targets the v2 Atlassian MCP server and retires v1 rovo", () => {
  // Issue #376. The server is no plugin table any more and never comes from the
  // Claude registry: Codex reaches it as its own service account only.
  assert.equal(Object.hasOwn(CAPABILITIES.pluginMcpServers || {}, ATLASSIAN_MCP_SERVER), false);
  assert.equal(CAPABILITIES.mcpServers.includes(ATLASSIAN_MCP_SERVER), false);
  assert.deepEqual(CAPABILITIES.retiredMcpServers, ["rovo", "kherep-linkedin-cli"]);
  assert.equal(CAPABILITIES.mcpServers.includes("rovo"), false);
  // Issue #1010.
  assert.deepEqual(CAPABILITIES.retiredManagedMcpServers, ["context7"]);
  assert.equal(Object.hasOwn(CAPABILITIES.pluginMcpServers || {}, "context7"), false);
  assert.equal(JSON.stringify(CAPABILITIES).includes("atlassian-rovo@openai-curated"), false);
});
test("uses canonical Kherep product identifiers", () => {
  assert.equal(AGENTS_START, "<!-- kherep:start -->");
  assert.equal(CONFIG_START, "# >>> Kherep Codex Maestro >>>");
  assert.equal(LOCAL_PLUGIN_ID, "kherep-maestro@kherep");
  const marketplace = JSON.parse(fs.readFileSync(
    path.join(here, "marketplace", ".agents", "plugins", "marketplace.json"),
    "utf8",
  ));
  assert.equal(marketplace.name, "kherep");
  assert.equal(marketplace.plugins[0].name, "kherep-maestro");
  assert.ok(fs.existsSync(path.join(
    here, "marketplace", "plugins", "kherep-maestro", "skills", "kherep-maestro-parity", "SKILL.md",
  )));
});
test("resolves the neutral default workspace and parses an explicit override", (t) => {
  const previousWorkspace = process.env.KHEREP_WORKSPACE;
  delete process.env.KHEREP_WORKSPACE;
  t.after(() => {
    if (previousWorkspace === undefined) delete process.env.KHEREP_WORKSPACE;
    else process.env.KHEREP_WORKSPACE = previousWorkspace;
  });
  const homeDir = path.join(os.tmpdir(), "kherep-home");
  fs.mkdirSync(path.join(homeDir, "retired-workspace-name"), { recursive: true });
  assert.equal(resolveWorkspace({ homeDir }, "darwin"), path.join(homeDir, "Kherep"));
  assert.deepEqual(parseArgs(["--workspace", path.join(homeDir, "custom")]), {
    workspace: path.join(homeDir, "custom"),
  });
});
test("workspace environment uses canonical values and rejects empty configuration", () => {
  const beforeCanonical = process.env.KHEREP_WORKSPACE;
  try {
    process.env.KHEREP_WORKSPACE = path.join(os.tmpdir(), "canonical-workspace");
    assert.equal(resolveWorkspace(), path.resolve(process.env.KHEREP_WORKSPACE));

    process.env.KHEREP_WORKSPACE = "";
    assert.throws(() => resolveWorkspace(), /KHEREP_WORKSPACE must not be empty/);
  } finally {
    if (beforeCanonical === undefined) delete process.env.KHEREP_WORKSPACE;
    else process.env.KHEREP_WORKSPACE = beforeCanonical;
  }
});
test("rolls every managed target back when installation fails", (t) => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configTarget = path.join(codexHome, "config.toml");
  fs.writeFileSync(configTarget, 'model = "keep"\n', "utf8");
  const brokerNames = [
    "atl-jira", "atl-jira-ccoder", "jira-adf", "jira-config", "jira-fields", "jira-links", "jira-transition-guard",
    "atlassian-credentials", "atlassian-cli-args", "atl-confluence", "confluence-contract", "confluence-content",
    "confluence-session",
    "confluence-related", "confluence-model-gates", "confluence-model-runner", "confluence-semantic-pool", "confluence-semantic-model", "confluence-codex-http", "confluence-codex-responses", "confluence-codex-metadata", "confluence-codex-auth", "confluence-codex-windows", "confluence-codex-platform", "confluence-codex-macos", "confluence-codex-macos-native", "confluence-codex-macos-pipe", "confluence-semantic-twg", "confluence-page-cli", "confluence-space-index", "confluence-text-search", "confluence-semantic", "confluence-neighbours", "confluence-neighbour-cli", "confluence-topic-query", "confluence-candidates", "confluence-stitch", "confluence-list-cli", "confluence-runtime-label",
    "confluence-label-cli",
    "confluence-pagination",
    "confluence-drainage-rules",
    "confluence-drainage-snapshot",
    "confluence-drainage-scan",
    "confluence-drainage-cli",
    "confluence-evidence",
    "confluence-evidence-report",
    "confluence-evidence-io",
    "confluence-evidence-cli",
    "confluence-claim-text",
    "confluence-observation-validate",
    "confluence-revision-staleness",
    "confluence-revision-staleness-git",
    "confluence-local-manifest",
    "confluence-local-cache",
    "confluence-local-lock",
    "confluence-local-encode",
    "confluence-local-scorer",
    "confluence-semantic-local",
    "confluence-local-channel",
    "confluence-local-client",
    "confluence-local-worker",

  ];
  for (const name of brokerNames) {
    const target = path.join(workspace, "tools", `${name}.mts`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `prior ${name}\n`, "utf8");
  }
  const failAfterAgentsWrite = (count: number): void => {
    if (count === 6) throw new Error("fixture failure");
  };
  assert.throws(
    () => install({ ...installOptions, afterWrite: failAfterAgentsWrite }),
    /fixture failure/,
  );
  assert.equal(fs.readFileSync(configTarget, "utf8"), 'model = "keep"\n');
  assert.equal(fs.existsSync(path.join(codexHome, "AGENTS.md")), false);
  assert.equal(fs.existsSync(path.join(codexHome, "hooks", "kherep-maestro-context.mts")), false);
  assert.equal(fs.existsSync(path.join(codexHome, "orchestra", "ROUTING.md")), false);
  assert.equal(fs.existsSync(path.join(codexHome, "orchestra", "registry-http-bridge.mts")), false);
  assert.equal(fs.existsSync(path.join(codexHome, "orchestra", "supergateway-secret-wrapper.mts")), false);
  for (const name of brokerNames) {
    assert.equal(
      fs.readFileSync(path.join(workspace, "tools", `${name}.mts`), "utf8"),
      `prior ${name}\n`,
    );
  }
});

// Issue #31, step 4: the control-plane delivery hook runs with --runtime codex
// for SessionStart, UserPromptSubmit and Stop; since issue #503 through the
// stable entry point, which runs this checkout's hook.
test("wires the control-plane delivery hook from the checkout and upgrades a block without it", (t) => {
  const { root, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hookPath = path.resolve(here, "..", "modules", "control-plane", "node", "deliver-hook.mts");
  assert.ok(fs.existsSync(hookPath));
  const group = (value: string, promptTimeout = 10) => {
    const deliver = { command: value, commandWindows: `& ${value}` };
    return [hookGroup("SessionStart", "startup|resume|clear|compact", [deliver]),
      hookGroup("UserPromptSubmit", "", [{ ...deliver, timeout: promptTimeout }]), hookGroup("Stop", "", [deliver])].join("\n\n");
  };
  const entry = path.join(installOptions.codexHome, "hooks", "kherep-maestro", "codex-control-plane-hook.mts");
  const groups = group(command(process.execPath, hookPath, "--runtime", "codex"));
  const result = install(installOptions);
  const config = fs.readFileSync(result.targets.config, "utf8");
  assert.equal(occurrences(config, group(command(process.execPath, "--disable-warning=ExperimentalWarning", entry, "deliver", "--runtime", "codex"), 18)), 1);
  assert.equal(occurrences(config, String.raw`codex-control-plane-hook.mts\" \"deliver\"`), 8);
  assert.equal(occurrences(config, "deliver-hook.mts"), 0);
  // Issue #325. The attribution hook beside it: a PreToolUse entry and a PostToolUse group.
  assert.equal(occurrences(config, String.raw`codex-control-plane-hook.mts\" \"attribution\"`), 4);
  // The existing hooks are untouched: without the three groups, the attribution
  // hook that only comes with them, and the commandWindows forms (issue #68) the
  // block is the one the previous installer wrote, and a reinstall recognises and
  // upgrades it.
  const hookDir = path.join(installOptions.codexHome, "hooks", "kherep-maestro");
  const previous = beforeShellDispatcher(config, hookDir).replace(`\n\n${groups}`, "").replace(/^commandWindows = .*\n/gm, "")
    .replace(/\n\n\[\[hooks\.PostToolUse\]\]\nmatcher = "\.\*"\n\n\[\[hooks\.PostToolUse\.hooks\]\]\ntype = "command"\ncommand = .*deliver-hook\.mts.*\ntimeout = 10(?=\n)/, "")
    .replace(/^\[sandbox_workspace_write\]\nwritable_roots = .*\n\n/m, "")
    .replace(/\n\n\[\[hooks\.PostToolUse\]\]\nmatcher = "Bash[^\n]*\n\n\[\[hooks\.PostToolUse\.hooks\]\]\ntype = "command"\ncommand = .*attribution-hook\.mts.*\ntimeout = 10(?=\n)/, "")
    .replace(/\n\n\[\[hooks\.PreToolUse\.hooks\]\]\ntype = "command"\ncommand = .*attribution-hook\.mts.*\ntimeout = 10(?=\n)/, "");
  assert.equal(occurrences(previous, "attribution-hook.mts"), 0);
  assert.notEqual(previous, config);
  fs.writeFileSync(result.targets.config, previous);
  assert.equal(fs.readFileSync(install(installOptions).targets.config, "utf8"), config);
});

// Issue #507, part 4. The dispatch-contract guard runs through the adapter; its deny
// reasons and its brief notice keep their top-level systemMessage (issue #505).
test("T3b the wired dispatch-contract command keeps the guard's deny, notice and systemMessage", (t) => {
  const { root, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = install(installOptions);
  const config = fs.readFileSync(result.targets.config, "utf8");
  const group = config.split("[[hooks.PreToolUse]]").find((block) => block.startsWith('\nmatcher = "Agent|spawn_agent"\n'))!;
  const wired = JSON.parse(/^command = (".*")$/m.exec(group)![1]!) as string;
  assert.match(wired, /codex-hook-adapter\.mts" ".*codex-dispatch-contract-guard\.mts" "pre" "--recall-dispatch"$/);
  // A proven integrity run first, so no re-check notice joins the guard's output.
  spawnSync(process.execPath, [path.join(result.targets.hookDir, "codex-hook-integrity.mts"), "--trigger", "fixture"],
    { input: "{}", encoding: "utf8", windowsHide: true, env: { ...process.env, CODEX_HOME: undefined } });
  const obsModel = fs.readFileSync(path.join(installOptions.codexHome, "agents", "codex-obs.toml"), "utf8").match(/^model = "(.*)"$/m)?.[1] ?? "";
  const run = (extra: Record<string, unknown>) => {
    const out = spawnSync(wired, { shell: true, encoding: "utf8", windowsHide: true, input: JSON.stringify({ hook_event_name: "PreToolUse",
      tool_name: "spawn_agent", tool_input: { task_name: "obs", message: "m", agent_type: "codex-obs", ...extra } }) });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout ? JSON.parse(out.stdout) as { hookSpecificOutput: Record<string, string>; systemMessage?: string } : undefined;
  };
  const denied = run({ model: "opus" })!;
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  assert.ok(denied.hookSpecificOutput.permissionDecisionReason!.includes("Unsupported Kherep agent model: opus"));
  assert.equal(denied.systemMessage, denied.hookSpecificOutput.permissionDecisionReason);
  const format = run({ model: obsModel })!;
  assert.match(String(format.hookSpecificOutput.permissionDecisionReason), /^Observation brief format: the brief marks no finding/);
  assert.equal(format.systemMessage, format.hookSpecificOutput.permissionDecisionReason);
  const notice = run({ model: obsModel, message: "- measured: code `npm test` -> 42 pass" })!;
  assert.equal(notice.hookSpecificOutput.permissionDecision, undefined, JSON.stringify(notice));
  assert.match(String(notice.hookSpecificOutput.additionalContext), /^Observation brief revision: finding 1 \(measured:\) is code-bound/);
  assert.equal(notice.systemMessage, notice.hookSpecificOutput.additionalContext);
  assert.equal(run({ model: obsModel, message: "- measured: code kherep@2733b35e2c102ac54295568509c68b18b6d92cab -- t.mts `node t.mts` -> 1 pass\n- relayed: the operator" }), undefined);
});

// Issue #507, part 4 (lead decision 8): the trust review leaves the three changed
// guards unrun until the operator trusts them, so the installer says so.
test("T13 replacing the managed block prints one trust-review line naming the three guards", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const LINE = "config.toml: the managed hook block was replaced; Codex skips a changed hook definition until it is reviewed and trusted in /hooks"
    + " (this upgrade changes the atlassian-destructive-guard, codex-dispatch-contract-guard, playwright-file-guard, SessionStart context and UserPromptSubmit context entries, which do not run until then)";
  const logged = (): { lines: string[]; result: ReturnType<typeof install> } => {
    const lines: string[] = [];
    return { lines, result: install({ ...installOptions, log: (line: string) => { lines.push(line); } }) };
  };
  const fresh = logged();
  assert.ok(!fresh.lines.some((line) => line.startsWith("config.toml: the managed hook block")), fresh.lines.join("\n"));
  const config = fs.readFileSync(fresh.result.targets.config, "utf8");
  fs.writeFileSync(fresh.result.targets.config, beforeAdaptedDirectGuards(config, path.join(codexHome, "hooks", "kherep-maestro")));
  const upgrade = logged();
  assert.deepEqual(upgrade.lines.filter((line) => line.startsWith("config.toml:")), [LINE]);
  assert.equal(fs.readFileSync(upgrade.result.targets.config, "utf8"), config);
  const again = logged();
  assert.ok(!again.lines.some((line) => line.startsWith("config.toml:")), again.lines.join("\n"));
});

// Issue #538: an upgrade from a c44f3e4 messaging block changes only the intent entry, and the
// trust-review line names it and none of the part 4 guards.
test("T14 replacing a c44f3e4 messaging block prints one trust-review line naming the messaging intent entry", (t) => {
  const { root, codexHome, installOptions } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const LINE = "config.toml: the managed hook block was replaced; Codex skips a changed hook definition until it is reviewed and trusted in /hooks"
    + " (this upgrade changes the SessionStart context, UserPromptSubmit context and messaging intent entries, which do not run until then)";
  const logged = (): { lines: string[]; result: ReturnType<typeof install> } => {
    const lines: string[] = [];
    return { lines, result: install({ ...installOptions, messagingClient: true, log: (line: string) => { lines.push(line); } }) };
  };
  const fresh = logged();
  const config = fs.readFileSync(fresh.result.targets.config, "utf8");
  fs.writeFileSync(fresh.result.targets.config, beforeAdaptedIntentHook(config, codexHome, installOptions.controlPlaneOutbox));
  const upgrade = logged();
  assert.deepEqual(upgrade.lines.filter((line) => line.startsWith("config.toml:")), [LINE]);
  assert.equal(fs.readFileSync(upgrade.result.targets.config, "utf8"), config);
  const again = logged();
  assert.ok(!again.lines.some((line) => line.startsWith("config.toml:")), again.lines.join("\n"));
});

test("explicit selected workspace binds both context hooks and an unbound upgrade names their trust review", t => {
  const { root, codexHome, installOptions, workspace } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = install(installOptions);
  const config = fs.readFileSync(first.targets.config, "utf8");
  const token = Buffer.from(workspace).toString("base64url");
  assert.equal((config.match(/--workspace-b64/g) || []).length, 4);
  assert.ok(config.includes(token));
  const stateFile = path.join(codexHome, 'hooks.state.json');
  fs.writeFileSync(stateFile, '{"synthetic":"preserve"}');
  fs.writeFileSync(first.targets.config, withoutContextWorkspace(config));
  const lines: string[] = [];
  install({ ...installOptions, log: line => lines.push(line) });
  assert.equal(fs.readFileSync(first.targets.config, "utf8"), config);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '{"synthetic":"preserve"}');
  assert.ok(lines.some(line => /SessionStart context and UserPromptSubmit context entries/.test(line)));
});
