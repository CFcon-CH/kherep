import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { prepareManagedConfig } from "./config-preservation.mts";
import { retiredCentralBrainRender } from "./retired-central-brain.mts";

import type { McpServerSpec } from "./contracts.mts";
import * as parityConfigApi from "./parity-config.mts";
import {
  render,
  renderBeforeHookIntegrity,
  renderBeforeHookIntegrityWithoutNativeHooks,
  renderBeforeResearchHooks,
  renderBeforeResearchHooksWithoutNativeHooks,
  renderBeforePostLegacyHooks,
  renderBeforePostLegacyHooksWithoutNativeHooks,
  renderBeforePostEditDispatcher,
  renderLegacyJavaScript,
  renderLegacyJavaScriptPrefix,
  renderMcp,
  renderPreviousNudges,
  renderPreviousNudgesPrefix,
} from "./parity-config.mts";

// Issue #325. main-checkout-guard is appended as the last entry of the shell
// PreToolUse group, after commit-guard and deploy-guard, so every positional
// trust key rendered before it stays valid. Read through the module namespace:
// the renderer is new, and a missing export must fail these tests, not the file.
const renderBeforeMainCheckoutGuard = Reflect.get(parityConfigApi, "renderBeforeMainCheckoutGuard") as
  ((options: Parameters<typeof render>[0]) => string) | undefined;
const renderBeforeMainCheckoutGuardWithoutNativeHooks =
  Reflect.get(parityConfigApi, "renderBeforeMainCheckoutGuardWithoutNativeHooks") as
  ((options: Parameters<typeof render>[0]) => string) | undefined;
const renderBeforeAttributionHook = Reflect.get(parityConfigApi, "renderBeforeAttributionHook") as
  ((options: Parameters<typeof render>[0]) => string) | undefined;

const SHARED_NUDGES = ["manifest-watch", "loc-watch", "umlaut-translit-watch", "simplify-nudge"];
const SHARED_GUARDS = ["commit-guard", "deploy-guard", "playwright-file-guard"];

test('literal native upgrade replaces only the exact previous native block', () => {
  const previous = Reflect.get(parityConfigApi, 'renderPreviousNativeHooks');
  assert.equal(typeof previous, 'function');
  // OP-1429. The previous block is one written for the retired Central Brain;
  // the upgrade has to recognise it and install the current unconfigured render.
  const retired = retiredCentralBrainRender({ mcpCli: '/synthetic/mcp.mjs', profile: '/synthetic/profile.json',
    nativeHooks: { contextCli: '/synthetic/context.js', captureCli: '/synthetic/capture.mjs' } }, '/synthetic/node');
  const options = { contextHook: '/synthetic/reminder.mts', hookDir: '/synthetic/hooks', node: '/synthetic/node',
    mcpServers: [] };
  const written = { ...options, memoryProvider: 'central-brain' as const, nativeHooks: retired.nativeHooks,
    mcpServers: [retired.server] };
  const managed = { ...options, startMarker: '# start synthetic', endMarker: '# end synthetic',
    retiredMcpServerNames: [], registryProjections: [], pluginMcpServers: {}, registry: '/synthetic/registry.json',
    registryBridge: '/synthetic/bridge.mts', registryRuntime: '/synthetic/runtime.mts', memoryNotifyHook: '/synthetic/notify.mts',
    retiredCentralBrain: retired };
  const frame = previous(written);
  const custom = '\n[[hooks.SessionStart]]\nmatcher = "custom"\n[[hooks.SessionStart.hooks]]\ncommand = "keep-hook"\n';
  const old = `${managed.startMarker}\n${frame}\n${managed.endMarker}${custom}`;
  const upgraded = prepareManagedConfig(old, managed).config;
  assert.ok(upgraded.includes(render(options).trim()));
  assert.doesNotMatch(upgraded, /central-brain|context\.js|capture\.mjs/);
  assert.ok(upgraded.includes(custom));
  assert.equal(upgraded.split(custom).length - 1, 1);
  assert.equal(prepareManagedConfig(upgraded, managed).config, upgraded);
  assert.throws(() => prepareManagedConfig(old.replace('Loading Kherep Maestro', 'unowned modification'), managed),
    /without an exact known managed fragment/);
});

test('every new native command argument rejects Windows expansion bytes before emission', { skip: process.platform !== 'win32' }, () => {
  for (const field of ['node', 'contextCli', 'captureCli', 'profile']) for (const suffix of ['%VAR%', '!', '"']) {
    const options = { contextHook: '/synthetic/reminder.mts', hookDir: '/synthetic/hooks', node: '/synthetic/node',
      mcpServers: [], memoryProvider: 'central-brain' as const,
      nativeHooks: { contextCli: '/synthetic/context.js', captureCli: '/synthetic/capture.mjs', profile: '/synthetic/profile.json' } };
    if (field === 'node') options.node += suffix;
    else Reflect.set(options.nativeHooks, field, Reflect.get(options.nativeHooks, field) + suffix);
    assert.throws(() => render(options), /^Error: Native hook command binding is invalid$/);
  }
});


test("quotes POSIX and PowerShell hook arguments independently and rejects unsupported inputs", () => {
  const executable = "/synthetic/node";
  const exceptional = "/synthetic/l'été (fixture) $literal.mts";
  const windowsPath = String.raw`C:\Synthetic workspace\child.mts`;
  const expected = {
    command: '"/synthetic/node" ' + "'/synthetic/l'\"'\"'été (fixture) $literal.mts'"
      + ' "' + windowsPath + '"',
    commandWindows: '& "/synthetic/node" ' + "'/synthetic/l''été (fixture) $literal.mts'" + ' "' + windowsPath + '"',
  };
  assert.deepEqual(parityConfigApi.hookCommands([executable, exceptional, windowsPath]), expected);
  const group = parityConfigApi.hookGroup("SessionStart", "", [expected]);
  assert.ok(group.includes("command = " + JSON.stringify(expected.command)));
  assert.ok(group.includes("commandWindows = " + JSON.stringify(expected.commandWindows)));
  const ordinary = ["node", "Synthetic (é) apostrophe's.mts", windowsPath];
  const old = ordinary.map(value => '"' + value + '"').join(" ");
  assert.deepEqual(parityConfigApi.hookCommands(ordinary), { command: old, commandWindows: "& " + old });
  for (const value of ["line\nbreak", "line\rbreak", "nul\0byte", "line\u2028break"]) {
    assert.throws(() => parityConfigApi.hookCommands([executable, value]), /Invalid hook command argument/);
  }
  for (const value of ["", 'literal"quote', "smart\u2019quote", "smart\u201cquote", "C:\\Synthetic workspace\\"]) {
    assert.throws(() => parityConfigApi.hookCommands([executable, value]), /not supported on Windows/);
  }
  assert.deepEqual(parityConfigApi.hookCommands([executable, '/synthetic/literal"quote'], false),
    { command: "\"/synthetic/node\" '/synthetic/literal\"quote'" });
});


test("only fixed renderer-equivalent bytes reach native shell argv", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hook-argv-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "fixture.mjs"), 'import fs from "node:fs"; '
    + 'fs.writeFileSync(new URL("./observed.json", import.meta.url), JSON.stringify(process.argv.slice(2)));\n');
  const expected = ["Synthetic café (fixture)", "O'Brien", "C:\\Synthetic workspace\\child", "O'Brien price $5"];
  const posix = `"node" "./fixture.mjs" "Synthetic café (fixture)" "O'Brien" "C:\\Synthetic workspace\\child" 'O'"'"'Brien price $5'`;
  const windows = `& "node" "./fixture.mjs" "Synthetic café (fixture)" "O'Brien" "C:\\Synthetic workspace\\child" 'O''Brien price $5'`;
  assert.deepEqual(parityConfigApi.hookCommands(["node", "./fixture.mjs", ...expected]),
    { command: posix, commandWindows: windows });

  const shellTests = [{ name: "Bash", shell: "bash", args: ["-c", posix] }];
  if (process.platform === "win32") {
    shellTests.push({ name: "PowerShell 7", shell: "pwsh",
      args: ["-NoProfile", "-NonInteractive", "-Command", windows] });
    if (process.env.SystemRoot) shellTests.push({ name: "Windows PowerShell 5.1",
      shell: path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-Command", windows] });
  }
  for (const { name, shell, args } of shellTests) await t.test(name, (native) => {
    const receipt = path.join(root, "observed.json");
    fs.rmSync(receipt, { force: true });
    const run = spawnSync(shell, args, { cwd: root, input: "", encoding: "utf8", windowsHide: true });
    if ((run.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return native.skip("shell unavailable");
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(receipt, "utf8")), expected);
  });
});

test("the native profile binding is serialized literally in the hook command", () => {
  const root = process.platform === "win32" ? "C:\\Synthetic" : "/synthetic";
  const node = path.join(root, process.platform === "win32" ? "node.exe" : "node");
  const cli = path.join(root, "space ' $() `tick.mjs");
  const profile = path.join(root, "profile ' $() `tick.json");
  const options = { contextHook: path.join(root, "reminder.mts"), hookDir: root, node,
    mcpServers: [], memoryProvider: "central-brain" as const,
    nativeHooks: { contextCli: cli, captureCli: cli, profile } };
  const expected = process.platform === "win32"
    ? `"${node}" "${cli}" "codex" "--profile" "${profile}"`
    : "'/synthetic/node' '/synthetic/space '\"'\"' $() `tick.mjs' 'codex' '--profile' '/synthetic/profile '\"'\"' $() `tick.json'";
  const group = render(options).split("[[hooks.UserPromptSubmit]]")[1]!.split("[[hooks.PostToolUse]]")[0]!;
  const native = [...group.matchAll(/^command = (.+)$/gm)].map((match) => match[1])
    .filter((value) => (JSON.parse(value) as string).includes("--profile"));
  assert.deepEqual(native.map((value) => JSON.parse(value)), [expected]);
  assert.deepEqual(native, [JSON.stringify(expected)]);
});

test("native hooks add exactly one command per event and preserve reminders and old renderers", () => {
  const options = { contextHook: "/synthetic/reminder.mts", hookDir: "/synthetic/hooks",
    node: "/synthetic/node", mcpServers: [], memoryProvider: "central-brain" as const,
    nativeHooks: { contextCli: "/synthetic/native-context.js", captureCli: "/synthetic/native-capture.mjs",
      profile: "/synthetic/profile.json" }, windowsHookCommands: false };
  const config = render(options);
  for (const [event, cli] of [["SessionStart", options.nativeHooks.contextCli],
    ["UserPromptSubmit", options.nativeHooks.contextCli], ["Stop", options.nativeHooks.captureCli],
    ["SessionEnd", options.nativeHooks.captureCli]]) {
    const group = config.split(`[[hooks.${event}]]`)[1]!.split(/\n\[\[hooks\.[A-Za-z]+\]\]/)[0]!;
    const commands = [...group.matchAll(/^command = (.+)$/gm)].map((m) => JSON.parse(m[1]!) as string);
    assert.equal(commands.filter((command) => command.includes(cli!)).length, 1);
    const expected = ['/synthetic/node', cli, 'codex', '--profile', '/synthetic/profile.json']
      .map(part => process.platform === 'win32' ? `"${part}"` : `'${part}'`).join(' ');
    assert.ok(commands.includes(expected));
    if (event === "SessionEnd") assert.match(group, /timeout = 3/);
    if (event === "SessionStart" || event === "UserPromptSubmit")
      assert.ok(commands[0]!.includes(options.contextHook));
  }
  assert.match(config, /codex-cbm-reminder\.mts/);
  assert.match(config, /codex-acceptance-gate\.mts/);
  assert.match(config, /codex-research-first\.mts/);
  assert.match(config, /codex-research-stop\.mts/);
  const stop = config.split("[[hooks.Stop]]")[1]!.split(/\n\[\[hooks\.[A-Za-z]+\]\]/)[0]!;
  assert.equal((stop.match(/codex-acceptance-gate\.mts/g) || []).length, 1);
  assert.equal((stop.match(/codex-observation-turn-completion\.mts/g) || []).length, 0);
  assert.equal((stop.match(/native-capture\.mjs/g) || []).length, 1);
  assert.ok(stop.indexOf("codex-acceptance-gate.mts") < stop.indexOf("native-capture.mjs"));
  assert.match(stop, /timeout = 30/);
  for (const renderer of [renderPreviousNudges, renderPreviousNudgesPrefix,
    renderLegacyJavaScript, renderLegacyJavaScriptPrefix]) {
    assert.equal(renderer(options), renderer({ ...options, nativeHooks: undefined }));
    assert.doesNotMatch(renderer(options), /codex-observation-turn-completion/);
  }
  assert.doesNotMatch(renderBeforePostLegacyHooks(options), /codex-observation-turn-completion/);
  assert.doesNotMatch(renderBeforePostLegacyHooksWithoutNativeHooks(options), /codex-observation-turn-completion/);
  assert.doesNotMatch(render({ ...options, memoryProvider: "unconfigured" }), /native-capture|native-context/);
});

test("exports the exact projection immediately before Codex research hooks", () => {
  const options = { contextHook: "/synthetic/context.mts", hookDir: "/synthetic/hooks",
    node: "/synthetic/node", mcpServers: [] };
  for (const previous of [
    renderBeforeResearchHooks(options), renderBeforeResearchHooksWithoutNativeHooks(options),
  ]) {
    assert.match(previous, /codex-confluence-delivery-check\.mts/);
    assert.match(previous, /codex-acceptance-gate\.mts/);
    assert.doesNotMatch(previous, /codex-research-(?:first|stop)\.mts/);
  }
  const current = render(options);
  assert.match(current, /codex-research-first\.mts/);
  assert.match(current, /codex-research-stop\.mts/);
});

test("upgrades the exact pre-research managed block and then settles", () => {
  const options = { contextHook: "/synthetic/context.mts", hookDir: "/synthetic/hooks",
    node: "/synthetic/node", mcpServers: [] };
  const managed = { ...options, startMarker: "# start synthetic", endMarker: "# end synthetic",
    retiredMcpServerNames: [], registryProjections: [], pluginMcpServers: {}, registry: "/synthetic/registry.json",
    registryBridge: "/synthetic/bridge.mts", registryRuntime: "/synthetic/runtime.mts",
    memoryNotifyHook: "/synthetic/notify.mts" };
  const old = `${managed.startMarker}\n${renderBeforeResearchHooks(options)}${managed.endMarker}`;
  const upgraded = prepareManagedConfig(old, managed).config;
  assert.match(upgraded, /codex-research-first\.mts/);
  assert.match(upgraded, /codex-research-stop\.mts/);
  assert.equal(prepareManagedConfig(upgraded, managed).config, upgraded);
});

// Issue #275. Codex trust keys are positional (<event>:<group>:<entry>), so the
// integrity hook may only be APPENDED: every entry rendered before it keeps its
// group and index, and the new one is the last of the Maestro SessionStart group.
function hookEntries(config: string): string[][] {
  return config.split(/^(?=\[\[hooks\.[A-Za-z]+\]\]$)/m).slice(1)
    .map((group) => group.split(/^\[\[hooks\.[A-Za-z]+\.hooks\]\]$/m).map((entry) => entry.trim()));
}

test("appends the Codex hook-integrity hook last in the Maestro SessionStart group and moves no other entry", () => {
  const base = { contextHook: "/synthetic/context.mts", hookDir: "/synthetic/hooks", node: "/synthetic/node",
    mcpServers: [], controlPlaneHook: "/synthetic/checkout/modules/control-plane/node/deliver-hook.mts" };
  const native = { ...base, memoryProvider: "central-brain" as const,
    nativeHooks: { contextCli: "/synthetic/context.js", captureCli: "/synthetic/capture.mjs", profile: "/synthetic/profile.json" } };
  for (const options of [base, native]) {
    // The projection right after the integrity hook arrived: today's minus the
    // hooks added since (issue #325).
    const current = hookEntries((renderBeforeMainCheckoutGuard ?? render)(options));
    const previous = hookEntries(renderBeforeHookIntegrity(options));
    assert.equal(current.length, previous.length, "no group added or removed");
    const changed = current.flatMap((group, index) => (group.length === previous[index]!.length ? [] : [index]));
    assert.equal(changed.length, 1, "exactly one group gained an entry");
    const group = current[changed[0]!]!;
    assert.match(group[0]!, /^\[\[hooks\.SessionStart\]\]/);
    assert.match(group.join("\n"), /Loading Kherep Maestro/, "it is the Maestro group");
    assert.deepEqual(group.slice(0, -1), previous[changed[0]!], "every earlier entry keeps its index");
    assert.match(group.at(-1)!, /codex-hook-integrity\.mts[\s\S]*\ntimeout = 30$/);
    if (options === native) assert.match(group.at(-2)!, /\/synthetic\/context\.js/, "after the optional native hook");
    current.forEach((entries, index) => index === changed[0] || assert.deepEqual(entries, previous[index]));
  }
});

test("upgrades the exact pre-integrity managed block and then settles", () => {
  const options = { contextHook: "/synthetic/context.mts", hookDir: "/synthetic/hooks",
    node: "/synthetic/node", mcpServers: [] };
  const managed = { ...options, startMarker: "# start synthetic", endMarker: "# end synthetic",
    retiredMcpServerNames: [], registryProjections: [], pluginMcpServers: {}, registry: "/synthetic/registry.json",
    registryBridge: "/synthetic/bridge.mts", registryRuntime: "/synthetic/runtime.mts",
    memoryNotifyHook: "/synthetic/notify.mts" };
  for (const previous of [renderBeforeHookIntegrity(options), renderBeforeHookIntegrityWithoutNativeHooks(options)]) {
    assert.doesNotMatch(previous, /codex-hook-integrity/);
    assert.match(previous, /codex-research-first\.mts/);
    const upgraded = prepareManagedConfig(`${managed.startMarker}\n${previous}${managed.endMarker}`, managed).config;
    assert.match(upgraded, /codex-hook-integrity\.mts/);
    assert.equal(prepareManagedConfig(upgraded, managed).config, upgraded);
  }
  for (const historical of [renderBeforeResearchHooks(options), renderBeforePostLegacyHooks(options),
    renderPreviousNudges(options), renderLegacyJavaScript(options)]) {
    assert.doesNotMatch(historical, /codex-hook-integrity/, "no older installer wrote the integrity hook");
  }
});

test("appends main-checkout-guard last in the shell PreToolUse group and moves no other entry", () => {
  assert.equal(typeof renderBeforeMainCheckoutGuard, "function");
  const base = { contextHook: "/synthetic/context.mts", hookDir: "/synthetic/hooks", node: "/synthetic/node",
    mcpServers: [], controlPlaneHook: "/synthetic/checkout/modules/control-plane/node/deliver-hook.mts" };
  const native = { ...base, memoryProvider: "central-brain" as const,
    nativeHooks: { contextCli: "/synthetic/context.js", captureCli: "/synthetic/capture.mjs", profile: "/synthetic/profile.json" } };
  for (const options of [base, native]) {
    // The projection right after the guard arrived: today's minus the hooks
    // added since (the attribution hook, issue #325 PR-A).
    const current = hookEntries((renderBeforeAttributionHook ?? render)(options));
    const previous = hookEntries(renderBeforeMainCheckoutGuard!(options));
    assert.equal(current.length, previous.length, "no group added or removed");
    const changed = current.flatMap((group, index) => (group.length === previous[index]!.length ? [] : [index]));
    assert.equal(changed.length, 1, "exactly one group gained an entry");
    const group = current[changed[0]!]!;
    assert.match(group[0]!, /^\[\[hooks\.PreToolUse\]\]\nmatcher = "Bash\|shell_command\|exec_command\|functions\\\\\.exec"$/);
    assert.deepEqual(group.slice(0, -1), previous[changed[0]!], "every earlier entry keeps its index");
    assert.match(group.at(-2)!, /deploy-guard\.mts/);
    assert.match(group.at(-1)!, /codex-hook-adapter\.mts[^\n]*main-checkout-guard\.mts\\" \\"pre\\"/);
    current.forEach((entries, index) => index === changed[0] || assert.deepEqual(entries, previous[index]));
  }
});

test("upgrades the exact pre-main-checkout-guard managed block and then settles", () => {
  assert.equal(typeof renderBeforeMainCheckoutGuardWithoutNativeHooks, "function");
  const options = { contextHook: "/synthetic/context.mts", hookDir: "/synthetic/hooks",
    node: "/synthetic/node", mcpServers: [] };
  const managed = { ...options, startMarker: "# start synthetic", endMarker: "# end synthetic",
    retiredMcpServerNames: [], registryProjections: [], pluginMcpServers: {}, registry: "/synthetic/registry.json",
    registryBridge: "/synthetic/bridge.mts", registryRuntime: "/synthetic/runtime.mts",
    memoryNotifyHook: "/synthetic/notify.mts" };
  for (const previous of [renderBeforeMainCheckoutGuard!(options), renderBeforeMainCheckoutGuardWithoutNativeHooks!(options)]) {
    assert.doesNotMatch(previous, /main-checkout-guard/);
    assert.match(previous, /codex-hook-integrity\.mts/);
    const upgraded = prepareManagedConfig(`${managed.startMarker}\n${previous}${managed.endMarker}`, managed).config;
    assert.match(upgraded, /codex-shell-checks\.mts/);
    assert.equal(prepareManagedConfig(upgraded, managed).config, upgraded);
  }
  for (const historical of [renderBeforeHookIntegrity(options), renderBeforeResearchHooks(options),
    renderBeforePostLegacyHooks(options), renderPreviousNudges(options), renderLegacyJavaScript(options)]) {
    assert.doesNotMatch(historical, /main-checkout-guard/, "no older installer wrote main-checkout-guard");
  }
});

test("exports the exact JavaScript predecessor projection renderers", () => {
  assert.equal(typeof Reflect.get(parityConfigApi, "renderLegacyJavaScript"), "function");
  assert.equal(typeof Reflect.get(parityConfigApi, "renderLegacyJavaScriptPrefix"), "function");
});

test("historical native and observation renderers retain their pre-research bytes", () => {
  const options = { contextHook: "/synthetic/context.mts", hookDir: "/synthetic/hooks", node: "/synthetic/node",
    mcpServers: [], memoryProvider: "central-brain" as const,
    nativeHooks: { contextCli: "/synthetic/context.js", captureCli: "/synthetic/capture.mjs", profile: "/synthetic/profile.json" } };
  const renderers = [
    Reflect.get(parityConfigApi, "renderPreviousNativeHooks") as (value: typeof options) => string,
    Reflect.get(parityConfigApi, "renderBeforeObservationHook") as (value: typeof options) => string,
    Reflect.get(parityConfigApi, "renderBeforeObservationHookWithoutNativeHooks") as (value: typeof options) => string,
  ];
  for (const renderer of renderers) {
    const historical = renderer(options);
    assert.doesNotMatch(historical, /codex-research-(?:first|stop)\.mts/);
    assert.doesNotMatch(historical, /codex-hook-integrity/);
  }
});

test("renders the exact JavaScript predecessor hook prefix and full MCP projection", () => {
  const options = {
    contextHook: "/codex/hooks/kherep-maestro-context.mts",
    hookDir: "/codex/hooks/kherep-maestro",
    mcpServers: [{ name: "fixture_service", transport: "http", authentication: "registry-bearer" }] as McpServerSpec[],
    node: "/usr/bin/node",
    registry: "/private/registry.json",
    registryBridge: "/codex/orchestra/registry-http-bridge.js",
  };
  const full = renderLegacyJavaScript(options);
  const prefix = renderLegacyJavaScriptPrefix(options);

  for (const name of [
    "kherep-maestro-context", "codex-hook-adapter", "codex-privacy-boundary-guard",
    "codex-dispatch-contract-guard", "codex-cbm-reminder", "codex-precompact-checkpoint",
    "codex-acceptance-gate",
  ]) assert.match(prefix, new RegExp(`${name}\\.js`));
  assert.doesNotMatch(prefix, /\.mts/);
  assert.match(prefix, /^# Managed Kherep Codex Maestro parity projection\./);
  assert.doesNotMatch(prefix, /\[mcp_servers\./);
  assert.ok(full.startsWith(`${prefix}\n\n[mcp_servers.fixture_service]`));
  assert.match(full, /args = \["\/codex\/orchestra\/registry-http-bridge\.js"\]/);
});

// Issue #237: the three shared guards were .js in every projection before batch
// 2, so the previous projection names them .js as well.
test("renders the previous Kherep projection with only the four nudges and three shared guards as JavaScript", () => {
  const options = {
    contextHook: "/codex/hooks/kherep-maestro-context.mts",
    hookDir: "/codex/hooks/kherep-maestro",
    mcpServers: [{ name: "fixture_service", transport: "http", authentication: "registry-bearer" }] as McpServerSpec[],
    pluginMcpServers: { atlassian: { url: "https://example.test/atlassian" } },
    node: "/usr/bin/node",
    registry: "/private/registry.json",
    registryBridge: "/codex/orchestra/registry-http-bridge.mts",
  };
  const current = render(options);
  const previous = renderPreviousNudges(options);
  const prefix = renderPreviousNudgesPrefix(options);

  let restored = previous;
  for (const name of [...SHARED_NUDGES, ...SHARED_GUARDS]) {
    assert.match(prefix, new RegExp(`${name}\\.js`));
    assert.doesNotMatch(previous, new RegExp(`${name}\\.mts`));
    restored = restored.replaceAll(`${name}.js`, `${name}.mts`);
  }
  assert.notEqual(previous, current);
  assert.equal(restored, renderBeforePostLegacyHooks({ ...options, windowsHookCommands: false }),
    "the previous projection differs from the exact pre-hook projection in those seven hook names only");
  assert.match(prefix, /^# Managed Kherep Codex Maestro parity projection\./);
  assert.match(prefix, /statusMessage = "Loading Kherep Maestro"/);
  assert.match(prefix, /codex-acceptance-gate\.mts/);
  assert.doesNotMatch(prefix, /codex-observation-turn-completion/);
  assert.doesNotMatch(prefix, /\[mcp_servers\./);
  assert.ok(previous.startsWith(`${prefix}\n\n[mcp_servers.fixture_service]`));
});

test("renders the full hook and MCP parity contract without secret values", () => {
  const mcpServers: McpServerSpec[] = [
    {
      name: "anonymous", transport: "http", authentication: "native",
      url: "https://anonymous.example.invalid/mcp",
    },
    { name: "codebase-memory-mcp", transport: "stdio", command: "/opt/cbm", args: ["mcp"] },
    {
      name: "fixture_service", sourceName: "fixture_service",
      transport: "http", authentication: "registry-bearer",
    },
  ];
  const config = render({
    contextHook: "/codex/hooks/context.mts",
    hookDir: "/codex/hooks/kherep",
    mcpServers,
    pluginMcpServers: {
      context7: { command: "npx", args: ["-y", "@upstash/context7-mcp@3.2.4"] },
      atlassian: { url: "https://example.test/atlassian" },
      openaiDeveloperDocs: { url: "https://example.test/docs" },
    },
    node: "/usr/bin/node",
    registry: "/private/registry.json",
    registryBridge: "/codex/orchestra/bridge.js",
  });
  for (const event of [
    "PreToolUse", "UserPromptSubmit", "PostToolUse", "SessionStart",
    "PreCompact", "Stop", "SubagentStart",
  ]) assert.match(config, new RegExp(`\\[\\[hooks\\.${event}\\]\\]`));
  for (const { name } of mcpServers) assert.match(config, new RegExp(`\\[mcp_servers\\.${name}\\]`));
  assert.equal((config.match(/KHEREP_MCP_SERVER_NAME/g) || []).length, 1);
  const anonymous = config.slice(
    config.indexOf("[mcp_servers.anonymous]"),
    config.indexOf("[mcp_servers.codebase-memory-mcp]"),
  );
  assert.match(anonymous, /url = "https:\/\/anonymous\.example\.invalid\/mcp"/);
  assert.doesNotMatch(anonymous, /command|args|env|KHEREP_MCP_/);
  const codebaseMemory = config.slice(
    config.indexOf("[mcp_servers.codebase-memory-mcp]"),
    config.indexOf("[mcp_servers.fixture_service]"),
  );
  assert.match(codebaseMemory, /command = "\/opt\/cbm"/);
  assert.match(codebaseMemory, /args = \["mcp"\]/);
  assert.doesNotMatch(codebaseMemory, /KHEREP_MCP_/);
  assert.match(config, /\[mcp_servers\.context7\]/);
  assert.match(config, /\[mcp_servers\.atlassian\][\s\S]*?url = "https:\/\/example\.test\/atlassian"/);
  assert.match(config, /\[mcp_servers\.openaiDeveloperDocs\][\s\S]*?url = "https:\/\/example\.test\/docs"/);
  assert.match(config, /codex-acceptance-gate\.mts/);
  assert.doesNotMatch(config, /codex-observation-(?:stop|turn-completion)\.mts/);
  assert.match(config, /codex-hook-adapter\.mts/);
  assert.doesNotMatch(config, /codex-memory-(prompt|notify)\.js/,
    "routing hooks must not forward prompt or turn content");
  const stop = config.split("[[hooks.Stop]]")[1]!.split(/\n\[\[hooks\.[A-Za-z]+\]\]/)[0]!;
  assert.doesNotMatch(stop, /transcript|Authorization|Bearer|token/i,
    "the Stop hook command must not receive transcripts or secrets");
  assert.match(config, /functions\\\\\.exec/);
  assert.doesNotMatch(config, /clq-accept-gate|ensure-daemon/);
  assert.doesNotMatch(config, /Authorization|Bearer|token/i);
});

test("renders native HTTP and registry bearer authentication through distinct transports", () => {
  const config = renderMcp({
    mcpServers: [
      {
        name: "oauth", transport: "http", authentication: "native",
        url: "https://oauth.example.invalid/mcp",
      },
      {
        name: "static", sourceName: "static-source",
        transport: "http", authentication: "registry-bearer",
      },
    ],
    node: "/usr/bin/node",
    registry: "/private/registry.json",
    registryBridge: "/codex/orchestra/bridge.mts",
  });
  const native = config.slice(0, config.indexOf("[mcp_servers.static]"));
  assert.match(native, /url = "https:\/\/oauth\.example\.invalid\/mcp"/);
  assert.doesNotMatch(native, /registry|bridge|KHEREP_MCP_/i);
  assert.match(config, /\[mcp_servers\.static\][\s\S]*KHEREP_MCP_SERVER_NAME = "static-source"/);
  assert.doesNotMatch(config, /Authorization|Bearer/);
});

test("auto-approves only known read-only Codebase Memory tools", () => {
  const config = renderMcp({
    mcpServers: [{
      name: "codebase-memory-mcp",
      transport: "stdio",
      command: "/opt/codebase-memory-mcp",
      args: [],
    }],
  });
  for (const name of [
    "index_status", "list_projects", "search_graph", "search_code",
    "trace_path", "detect_changes", "query_graph", "get_graph_schema",
    "get_code_snippet", "get_architecture",
  ]) {
    assert.match(config, new RegExp(
      `\\[mcp_servers\\.codebase-memory-mcp\\.tools\\.${name}\\]\\napproval_mode = "approve"`,
    ));
  }
  for (const name of ["index_repository", "delete_project", "manage_adr", "ingest_traces"]) {
    assert.doesNotMatch(config, new RegExp(`tools\\.${name}`));
  }
  assert.doesNotMatch(config, /tools\.future_tool/);

  const httpConfig = renderMcp({
    mcpServers: [{
      name: "codebase-memory-mcp", sourceName: "codebase-memory-mcp",
      transport: "http", authentication: "registry-bearer",
    }],
    node: "/usr/bin/node",
    registry: "/private/registry.json",
    registryBridge: "/codex/orchestra/bridge.js",
  });
  assert.doesNotMatch(httpConfig, /\.tools\./);

  const otherStdioConfig = renderMcp({
    mcpServers: [{ name: "other", transport: "stdio", command: "/opt/other", args: [] }],
  });
  assert.doesNotMatch(otherStdioConfig, /\.tools\./);
});

test("rejects an unknown managed MCP projection transport", () => {
  assert.throws(
    () => renderMcp({
      mcpServers: [{ name: "invalid", transport: "sse" }],
      node: "/usr/bin/node",
      registry: "/private/registry.json",
      registryBridge: "/codex/orchestra/bridge.js",
    }),
    /Unsupported MCP projection transport: invalid/,
  );
});

// OP-1409. Adding a hook to the current projection leaves every installed block
// one version behind, and the upgrade refuses to replace a block it cannot
// attribute. On 2026-09-22 the delivery-check hook was added, the legacy-era
// renders were filtered and the immediately previous render was not, so an
// installation written the day before became unupgradeable. Codex found it by
// running a synthetic upgrade rather than by reading the diff.
test('an installation predating every post-legacy hook is still recognised as managed', () => {
  const options = { contextHook: '/synthetic/reminder.mts', hookDir: '/synthetic/hooks', node: '/synthetic/node',
    mcpServers: [] };
  const managed = { ...options, startMarker: '# start synthetic', endMarker: '# end synthetic',
    retiredMcpServerNames: [], registryProjections: [], pluginMcpServers: {}, registry: '/synthetic/registry.json',
    registryBridge: '/synthetic/bridge.mts', registryRuntime: '/synthetic/runtime.mts', memoryNotifyHook: '/synthetic/notify.mts' };

  const current = renderBeforePostEditDispatcher(options);
  const names = Reflect.get(parityConfigApi, 'POST_LEGACY_HOOKS') as string[];
  assert.ok(Array.isArray(names) && names.length > 0, 'without a post-legacy hook this test measures nothing');

  // The oldest post-legacy block: today's projection minus every hook that did
  // not exist yet. Immediate predecessors have dedicated exact renderers below.
  const previous = current.split('\n\n').filter((block) => !names.some((n) => block.includes(n))).join('\n\n');
  assert.notEqual(previous, current, 'the newest hook has to be visible in the current projection');

  const old = `${managed.startMarker}\n${previous}\n${managed.endMarker}`;
  const upgraded = prepareManagedConfig(old, managed).config;
  assert.match(upgraded, /codex-confluence-delivery-check\.mts/);
  assert.match(upgraded, /codex-post-edit-checks\.mts/);
  assert.doesNotMatch(upgraded, /codex-observation-turn-completion\.mts/);
  assert.equal(prepareManagedConfig(upgraded, managed).config, upgraded, 'the upgrade has to settle');
});

test("quiet projection upgrades both previous Stop variants and keeps acceptance", () => {
  const options = { contextHook: "/synthetic/context.mts", hookDir: "/synthetic/hooks",
    node: "/synthetic/node", mcpServers: [] };
  const managed = { ...options, startMarker: "# start synthetic", endMarker: "# end synthetic",
    retiredMcpServerNames: [], registryProjections: [], pluginMcpServers: {}, registry: "/synthetic/registry.json",
    registryBridge: "/synthetic/bridge.mts", registryRuntime: "/synthetic/runtime.mts",
    memoryNotifyHook: "/synthetic/notify.mts" };
  for (const observationStopHook of [true, false]) {
    const old = `${managed.startMarker}\n${render({ ...options, observationStopHook })}${managed.endMarker}`;
    const upgraded = prepareManagedConfig(old, managed).config;
    const stop = upgraded.split("[[hooks.Stop]]")[1]!.split("[[hooks.SubagentStart]]")[0]!;
    assert.match(stop, /codex-acceptance-gate\.mts/);
    assert.doesNotMatch(stop, /codex-observation-(?:stop|turn-completion)\.mts/);
    assert.equal(prepareManagedConfig(upgraded, managed).config, upgraded);
  }
});

test("Mac observation Stop projection replaces only the acceptance command", () => {
  const options = { contextHook: "/synthetic/context.mts", hookDir: "/synthetic/hooks",
    node: "/synthetic/node", mcpServers: [], observationStopHook: true };
  const mac = render(options);
  const other = render({ ...options, observationStopHook: false });
  const macStop = mac.split("[[hooks.Stop]]")[1]!.split("[[hooks.SubagentStart]]")[0]!;
  const otherStop = other.split("[[hooks.Stop]]")[1]!.split("[[hooks.SubagentStart]]")[0]!;
  assert.match(macStop, /codex-observation-stop\.mts/);
  assert.doesNotMatch(macStop, /codex-acceptance-gate\.mts/);
  assert.match(otherStop, /codex-acceptance-gate\.mts/);
  assert.doesNotMatch(otherStop, /codex-observation-stop\.mts/);
});
test('exports exact renderers for the immediately preceding observation-free projection', () => {
  const options = { contextHook: '/synthetic/reminder.mts', hookDir: '/synthetic/hooks', node: '/synthetic/node',
    mcpServers: [], memoryProvider: 'central-brain' as const,
    nativeHooks: { contextCli: '/synthetic/context.js', captureCli: '/synthetic/capture.mjs', profile: '/synthetic/profile.json' } };
  for (const name of ['renderBeforeObservationHook', 'renderBeforeObservationHookWithoutNativeHooks']) {
    const renderer = Reflect.get(parityConfigApi, name) as ((value: typeof options) => string) | undefined;
    assert.equal(typeof renderer, 'function');
    if (!renderer) continue;
    const previous = renderer(options);
    assert.match(previous, /codex-confluence-delivery-check\.mts/);
    assert.doesNotMatch(previous, /codex-observation-turn-completion\.mts/);
    assert.doesNotMatch(previous, /codex-research-(?:first|stop)\.mts/);
  }
  const oldest = renderBeforePostLegacyHooks(options);
  assert.doesNotMatch(oldest, /codex-confluence-delivery-check\.mts/);
  assert.doesNotMatch(oldest, /codex-observation-turn-completion\.mts/);
});

test("workspace binding changes only the two context definitions and passes the token literally", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-command-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "synthetic-context.mjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
  const contextHook = path.resolve("/synthetic/space directory/synthetic-context.mjs");
  const workspace = path.resolve("/synthetic/space ' $() `tick/Ünicode");
  const options = { contextHook, hookDir: path.dirname(contextHook), node: path.resolve("/synthetic/node"), mcpServers: [] };
  const old = render(options), bound = render({ ...options, contextWorkspace: workspace });
  const token = Buffer.from(workspace).toString("base64url");
  assert.equal(bound.replaceAll(JSON.stringify(` "--workspace-b64" "${token}"`).slice(1, -1), ""), old);
  const expected = `"${options.node}" "${contextHook}" "--workspace-b64" "${token}"`;
  const commands = [...bound.matchAll(/^command = (.+)$/gm)].map((match) => match[1])
    .filter((value) => (JSON.parse(value) as string).includes(contextHook));
  assert.deepEqual(commands.map((value) => JSON.parse(value)), [expected, expected]);
  assert.deepEqual(commands, [JSON.stringify(expected), JSON.stringify(expected)]);

  const result = process.platform === "win32"
    ? spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
      '& node "./synthetic-context.mjs" "--workspace-b64" $env:KHEREP_TEST_WORKSPACE_TOKEN'], {
      cwd: root, encoding: "utf8", env: { ...process.env, KHEREP_TEST_WORKSPACE_TOKEN: token },
    })
    : spawnSync("/bin/sh", ["-c", 'node ./synthetic-context.mjs --workspace-b64 "$1"', "fixture", token], {
      cwd: root, encoding: "utf8",
    });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["--workspace-b64", token]);
  assert.equal(Buffer.from(token, "base64url").toString("utf8"), workspace);
});
