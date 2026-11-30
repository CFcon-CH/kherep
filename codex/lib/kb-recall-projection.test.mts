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
  const before = render({ ...options, omitRecall: true });
  assert.deepEqual(settings(before, "codex-research-first"), ["10"]);
  assert.deepEqual(settings(before, "codex-dispatch-contract-guard"), ["10"]);
  assert.doesNotMatch(before, /--recall-dispatch/);
  const custom = '[[hooks.PreToolUse]]\nmatcher = "operator"\n[[hooks.PreToolUse.hooks]]\ncommand = "operator"\n';
  const prior = "# start\n" + before + "\n# end\n" + custom;
  const upgraded = prepareManagedConfig(prior, { ...options, memoryProvider: "unconfigured", startMarker: "# start", endMarker: "# end",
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
