import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { syntheticHookHome } from "./coverage-boundaries.fixture.mts";

test("dispatch recall preserves the same verdict when the dispatch or installation is ineligible", (t) => {
  const { home, env } = syntheticHookHome(t, "kherep-dispatch-recall-");
  const workspace = path.join(home, "workspace");
  const receipt = path.join(home, "orchestra", "parity-receipt.json");
  const marker = path.join(home, "provider-ran");
  const broker = path.join(workspace, "tools", "atl-confluence.mts");
  const config = path.join(home, "kherep", "confluence.json");
  for (const file of [receipt, broker, config]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(config, '{"spaceKey":"KB","spaceId":"90"}');
  fs.writeFileSync(broker, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran");`);
  const target = pathToFileURL(path.join(import.meta.dirname, "kb-recall-dispatch.mts")).href;
  const probe = path.join(home, "probe.mjs");
  fs.writeFileSync(probe, `
import assert from "node:assert/strict";
import fs from "node:fs";
import { recallDispatch } from ${JSON.stringify(target)};
const payload = {
  hook_event_name: "PreToolUse", cwd: ${JSON.stringify(workspace)}, tool_name: "spawn_agent",
  tool_input: { agent_type: "synthetic-worker", message: "Review the synthetic task delivery safeguards" },
};
const original = { reason: "", notice: "synthetic guard evidence" };
const skip = async (changes = {}, verdict = original, timeout = 2000) => {
  assert.strictEqual(await recallDispatch({ ...payload, ...changes }, verdict, timeout), verdict);
};
await skip({}, { decision: "deny", reason: "guard refused dispatch" });
await skip({}, { decision: "allow", reason: "", updated: {} });
await skip({}, original, 99);
await skip({ hook_event_name: "PostToolUse" });
await skip({ tool_name: "irrelevant" });
await skip({ tool_input: undefined });
await skip({ tool_input: { message: 17 } });
for (const agent_type of ["codex-obs", "blocker-advisor-terra"]) {
  await skip({ tool_input: { ...payload.tool_input, agent_type } });
}
await skip(); // No installer receipt.
fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({
  schemaVersion: 1, recall: { workspace: payload.cwd },
}));
process.env.KHEREP_RECALL = "off";
await skip();
delete process.env.KHEREP_RECALL;
await skip({ tool_input: { ...payload.tool_input, message: "OK." } });
assert.equal(fs.existsSync(${JSON.stringify(marker)}), false);
`);
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", probe],
    { env, encoding: "utf8", windowsHide: true, timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
  assert.equal(fs.existsSync(marker), false);
});
