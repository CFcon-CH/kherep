import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { componentHash } from "./component-hash.mts";
import type { Capabilities, PlannedAgentOutput } from "./contracts.mts";
import { InstallTransaction } from "./install-transaction.mts";
import { fixtureResolution } from "./model-policy.fixture.mts";
import { newest, project, uniqueName } from "./parity-projection.mts";

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

// A synthetic repository and canonical plugin snapshot: one compatibility skill,
// no active skills or commands, and the given plugins with an agents/ folder.
function fixture(t: TestContext, plugins: { id: string; mode: string; target?: string }[], agents: Capabilities["agents"] = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-projection-edges-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, "repo"), codexHome = path.join(root, "codex"), pluginSourceRoot = path.join(root, "plugins");
  write(path.join(repoRoot, "claude", "_deprecated", "skills", "compat", "SKILL.md"), "---\nname: old-name\ndescription: Old.\n---\nUse ~/.claude here.\n");
  write(path.join(repoRoot, "claude", "_deprecated", "skills", "compat", "references", "notes.md"), "Notes.\n");
  write(path.join(repoRoot, "claude", "_deprecated", "skills", "compat", "data.json"), "{}\n");
  write(path.join(repoRoot, "codex", "session-kickoff", "protocol.md"), "Protocol.\n");
  for (const name of Object.keys(agents)) write(path.join(repoRoot, "claude", "agents", `${name}.md`), "---\ndescription: Synthetic.\n---\nWork.\n");
  const entries = plugins.filter(plugin => ["agent", "project"].includes(plugin.mode)).map(plugin => {
    const dir = path.join(pluginSourceRoot, plugin.id.split("@")[0]!);
    write(path.join(dir, "agents", "helper.md"), "---\ndescription: Helper.\nmodel: haiku\n---\nHelp.\n");
    return { id: plugin.id, version: "1.0.0", path: path.basename(dir), contentSha256: componentHash(dir) };
  });
  write(path.join(pluginSourceRoot, "manifest.json"), JSON.stringify({ plugins: entries }));
  const capabilities = { kherepSkills: { active: [], compatibility: ["compat"] }, commands: [], agents, plugins,
    mcpServers: [], retiredManagedMcpServers: [], modelResolution: fixtureResolution() } as unknown as Capabilities;
  const transaction = new InstallTransaction(codexHome, path.join(root, "backup"));
  return { root, repoRoot, codexHome, pluginSourceRoot, capabilities, transaction };
}

test("newest picks the latest stamp from a list, a single row or nothing", () => {
  assert.deepEqual(newest([{ version: "1", installedAt: "2026-01-01" }, { version: "2", lastUpdated: "2026-02-01" }, { version: "3" }]),
    { version: "2", lastUpdated: "2026-02-01" });
  assert.deepEqual(newest({ version: "only" }), { version: "only" });
  assert.equal(newest(null), null);
  assert.equal(newest([]), null);
});

test("uniqueName prefixes a taken name and then numbers it", () => {
  const used = new Set(["demo", "plugin-demo", "plugin-demo-2"]);
  assert.equal(uniqueName("Demo", used, "plugin"), "plugin-demo-3");
  assert.equal(uniqueName("fresh", used, "plugin"), "fresh");
  assert.ok(used.has("plugin-demo-3") && used.has("fresh"));
});

test("projects a compatibility skill as explicit-only and reports plugin statuses by mode", (t) => {
  const plugins = [{ id: "native@x", mode: "native", target: "native-target" }, { id: "none@x", mode: "not-applicable" },
    { id: "manual@x", mode: "manual" }, { id: "helper@x", mode: "agent" }];
  const context = fixture(t, plugins);
  write(path.join(context.codexHome, "skills", "compat", "SKILL.md"), "previous\n");
  const receipt = project(context);
  assert.deepEqual(receipt.skills, [{ name: "compat", source: "kherep-compatibility", status: "replaced-with-backup-explicit-only" }]);
  const skill = fs.readFileSync(path.join(context.codexHome, "skills", "compat", "SKILL.md"), "utf8");
  assert.match(skill, /^name: compat$/m);
  assert.doesNotMatch(skill, /old-name/);
  assert.match(fs.readFileSync(path.join(context.codexHome, "skills", "compat", "agents", "openai.yaml"), "utf8"), /allow_implicit_invocation: false/);
  assert.equal(fs.readFileSync(path.join(context.codexHome, "skills", "compat", "data.json"), "utf8"), "{}\n");
  assert.deepEqual(receipt.plugins.map(row => [row.id, row.target, row.status]), [
    ["native@x", "native-target", "target-declared-restart-required"], ["none@x", null, "not-applicable"],
    ["manual@x", null, "source-missing"], ["helper@x", null, "projected"]]);
  assert.deepEqual(receipt.agents, [{ name: "helper", source: "helper@x", status: "projected" }]);
  assert.equal(receipt.agentDefaults.helper!.role, "researcher");
});

test("a fresh compatibility skill is reported as installed", (t) => {
  const receipt = project(fixture(t, []));
  assert.deepEqual(receipt.skills, [{ name: "compat", source: "kherep-compatibility", status: "installed-explicit-only" }]);
});

test("plugin agents need a resolved model policy without planned outputs", (t) => {
  const context = fixture(t, [{ id: "helper@x", mode: "agent" }]);
  delete (context.capabilities as { modelResolution?: unknown }).modelResolution;
  assert.throws(() => project(context), /^Error: Plugin projection requires a resolved model policy$/);
});

test("planned agent outputs are written byte for byte for Kherep and plugin agents", (t) => {
  const context = fixture(t, [{ id: "helper@x", mode: "agent" }], { worker: { role: "builder" }, custom: { role: "support", source: "claude/agents/custom.md", as: "renamed" } });
  const plugin = `helper@x:${path.relative(context.repoRoot, path.join(context.pluginSourceRoot, "helper", "agents")).split(path.sep).join("/")}/helper.md`;
  const planned = (installedName: string): PlannedAgentOutput => ({ installedName, content: `name = "${installedName}"\n`, role: "support", model: "gpt-5.6-terra", reasoning: "low" });
  const agentOutputs = new Map([["kherep:claude/agents/worker.md", planned("worker")], ["kherep:claude/agents/custom.md", planned("renamed")], [plugin, planned("helper-agent")]]);
  write(path.join(context.codexHome, "agents", "worker.toml"), "previous\n");
  const receipt = project({ ...context, agentOutputs });
  assert.deepEqual(receipt.agents, [{ name: "worker", status: "replaced-with-backup" }, { name: "renamed", status: "installed" },
    { name: "helper-agent", source: "helper@x", status: "projected" }]);
  assert.equal(fs.readFileSync(path.join(context.codexHome, "agents", "helper-agent.toml"), "utf8"), 'name = "helper-agent"\n');
  assert.deepEqual(receipt.agentDefaults.renamed, { role: "support", model: "gpt-5.6-terra", reasoning: "low" });
  agentOutputs.delete(plugin);
  assert.throws(() => project({ ...fixture(t, [{ id: "helper@x", mode: "agent" }], {}), agentOutputs }), /^Error: Planned agent output missing: helper@x:/);
});
