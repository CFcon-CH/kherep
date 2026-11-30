import assert from "node:assert/strict";
import test from "node:test";

import { prepareManagedConfig } from "./config-preservation.mts";
import { render, type RenderOptions } from "./parity-config.mts";

const options = { contextHook: "/synthetic/context.mts", contextWorkspace: "/synthetic/recall",
  hookDir: "/synthetic/hooks", node: "/synthetic/node", controlPlaneHook: "/synthetic/deliver.mts",
  mcpServers: [],
} satisfies RenderOptions;

function settings(text: string, name: string): string[] {
  return text.split("\n\n").filter(block => block.includes(name)).map(block => block.match(/^timeout = (\d+)$/m)?.[1] ?? "");
}

test("only Auto Recall paths get deadline margin and the exact predecessor is replaced", () => {
  const before = render(options);
  assert.deepEqual(settings(before, "codex-research-first"), ["10"]);
  assert.deepEqual(settings(before, "codex-dispatch-contract-guard"), ["10"]);
  assert.doesNotMatch(before, /--recall-dispatch/);
  const custom = '[[hooks.PreToolUse]]\nmatcher = "operator"\n[[hooks.PreToolUse.hooks]]\ncommand = "operator"\n';
  const prior = "# start\n" + before + "\n# end\n" + custom;
  const upgraded = prepareManagedConfig(prior, { ...options, recallHooks: true, memoryProvider: "unconfigured", startMarker: "# start", endMarker: "# end",
    retiredMcpServerNames: [], registryProjections: [], pluginMcpServers: {}, registry: "/synthetic/registry.json",
    registryBridge: "/synthetic/bridge.mts", registryRuntime: "/synthetic/runtime.mts", memoryNotifyHook: "/synthetic/notify.mts" });
  assert.equal(upgraded.managedFragment, "replaced");
  assert.ok(upgraded.config.includes(custom));
  assert.match(upgraded.config, /--recall-dispatch/);
  assert.deepEqual(settings(upgraded.config, "codex-research-first"), ["18"]);
  assert.deepEqual(settings(upgraded.config, "codex-dispatch-contract-guard"), ["22"]);
  assert.deepEqual(settings(upgraded.config, "codex-research-stop"), ["30"]);
  const cp = settings(upgraded.config, '\\"deliver\\" \\"--runtime\\"');
  assert.deepEqual(cp, ["10", "18", "10", "10"]);
});


test("recall stays unchanged across workspace bindings and rejects a hybrid legacy fragment", () => {
  const managed = { ...options, recallHooks: true, memoryProvider: "unconfigured" as const, startMarker: "# start", endMarker: "# end",
    retiredMcpServerNames: [], registryProjections: [], pluginMcpServers: {}, registry: "/synthetic/registry.json",
    registryBridge: "/synthetic/bridge.mts", registryRuntime: "/synthetic/runtime.mts", memoryNotifyHook: "/synthetic/notify.mts" };
  const unbound = { ...options, contextWorkspace: undefined };
  const boundCurrent = render({ ...options, recallHooks: true });
  const unboundCurrent = render({ ...unbound, recallHooks: true });
  const token = Buffer.from(options.contextWorkspace).toString("base64url");
  const binding = JSON.stringify(' "--workspace-b64" "' + token + '"').slice(1, -1);
  assert.equal(boundCurrent.replaceAll(binding, ""), unboundCurrent);

  const frame = (fragment: string) => "# start\n" + fragment + "\n# end\n";
  for (const previous of [render(unbound), unboundCurrent]) {
    const upgrade = prepareManagedConfig(frame(previous), managed);
    assert.equal(upgrade.managedFragment, "replaced");
    assert.ok(upgrade.config.includes(boundCurrent.trim()));
  }

  const old = render({ ...unbound, omitAdaptedDirectGuards: true, omitSelfAssignmentHook: true });
  const hybrid = old.split("\n\n").map(block => block.includes("codex-research-first.mts")
    ? block.replace("timeout = 10", "timeout = 18") : block).join("\n\n");
  assert.notEqual(hybrid, old);
  assert.throws(() => prepareManagedConfig(frame(hybrid), managed), /without an exact known managed fragment/);
});
