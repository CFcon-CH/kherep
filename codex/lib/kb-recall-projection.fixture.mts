import assert from "node:assert/strict";
import path from "node:path";
import { command, controlPlaneCommand, hookGroup } from "./parity-config.mts";

// Reconstruct the independently known pre-recall commands from an installed
// fixture before applying older changes. Production only compares exact renders.
export function beforeRecall(config: string, node: string, hookDir: string): string {
  const withTimeout = (value: string, timeout: number) => ({ command: value, commandWindows: "& " + value, timeout });
  const adapter = path.join(hookDir, "codex-hook-adapter.mts");
  const guard = path.join(hookDir, "codex-dispatch-contract-guard.mts");
  const dispatch = (enabled: boolean) => hookGroup("PreToolUse", "Agent|spawn_agent", [
    withTimeout(command(node, adapter, guard, "pre", ...(enabled ? ["--recall-dispatch"] : [])), enabled ? 22 : 10),
  ]);
  const research = (timeout: number) => hookGroup("UserPromptSubmit", "", [
    withTimeout(command(node, path.join(hookDir, "codex-research-first.mts")), timeout),
  ]).slice("[[hooks.UserPromptSubmit]]".length);
  const delivery = (timeout: number) => hookGroup("UserPromptSubmit", "", [
    withTimeout(controlPlaneCommand(node, hookDir, "deliver"), timeout),
  ]);
  for (const [current, predecessor] of [[dispatch(true), dispatch(false)], [research(18), research(10)], [delivery(18), delivery(10)]]) {
    assert.equal(config.split(current).length, 2, "the current recall definition appears once");
    config = config.replace(current, predecessor);
  }
  return config;
}
