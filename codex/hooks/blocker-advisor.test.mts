import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { resolveBlockerAdvisor } from "./cbm-reminder.mts";
import type { Capabilities } from "../lib/contracts.mts";
import { fixtureModelCatalog, fixtureResolution } from "../lib/model-policy.fixture.mts";
import { resolveCapabilities } from "../lib/model-policy.mts";
import { prepareInstallSelection } from "../lib/model-selection-install.mts";
import { workingTreeReader } from "../lib/model-selection-git.mts";
import { withoutTypeStrippingWarning } from "../lib/node-warning-fixture.mts";
import { copySource } from "./hook-adapter.fixture.mts";

function snapshot() {
  const manifest = JSON.parse(fs.readFileSync(new URL("../parity/capabilities.json", import.meta.url), "utf8")) as Capabilities;
  return resolveCapabilities(manifest, fixtureResolution());
}

test("a verified active model routes only to the next installed advice profile", async () => {
  const policy = snapshot();
  for (const [active, agentType, model, reasoningEffort] of [
    ["gpt-6-luna", "blocker-advisor-terra", "gpt-5.6-terra", "medium"],
    ["gpt-5.6-terra", "blocker-advisor-sol", "gpt-6.10-sol", "high"],
    ["gpt-6.9-sol", "blocker-advisor-astra", "gpt-6-astra", "high"],
  ]) {
    assert.deepEqual(await resolveBlockerAdvisor(active, policy), {
      status: "ready", agentType, model, reasoningEffort,
    }, active);
  }
});

test("Astra is terminal and unverified model identities cannot yield a route", async () => {
  assert.deepEqual(await resolveBlockerAdvisor("gpt-6-astra", undefined), { status: "no-route", reason: "terminal-astra" });
  for (const active of [undefined, "blocker-advisor-terra", "gpt-6-luna-preview", "gpt-6", "gpt-6-terra "]) {
    assert.deepEqual(await resolveBlockerAdvisor(active, snapshot()), { status: "no-route", reason: "unknown-effective-model" });
  }
});

test("an unavailable immediate advisor never falls through to a higher profile", async () => {
  const policy = snapshot();
  delete policy.agents["blocker-advisor-terra"];
  assert.deepEqual(await resolveBlockerAdvisor("gpt-6-luna", policy), { status: "no-route", reason: "next-profile-missing" });
});

test("a profile projected from a different source or into the wrong family is refused", async () => {
  const wrongSource = snapshot();
  wrongSource.agents["blocker-advisor-terra"].source = "codex/agents/atlassian-broker.md";
  assert.deepEqual(await resolveBlockerAdvisor("gpt-6-luna", wrongSource), { status: "no-route", reason: "next-profile-mismatched" });
  const wrongFamily = snapshot();
  wrongFamily.agents["blocker-advisor-terra"].model = "gpt-6.10-sol";
  wrongFamily.projectedAgents!["blocker-advisor-terra"].model = "gpt-6.10-sol";
  assert.deepEqual(await resolveBlockerAdvisor("gpt-6-luna", wrongFamily), { status: "no-route", reason: "next-profile-mismatched" });
});

test("a destination pair absent from the installed support evidence is refused", async () => {
  const policy = snapshot();
  policy.agents["blocker-advisor-terra"].reasoning = "ultra";
  policy.projectedAgents!["blocker-advisor-terra"].reasoning = "ultra";
  assert.deepEqual(await resolveBlockerAdvisor("gpt-6-luna", policy), { status: "no-route", reason: "next-pair-unsupported" });
});

test("the resolver never guesses from a missing or inconsistent snapshot", async () => {
  assert.deepEqual(await resolveBlockerAdvisor("gpt-6-luna", undefined), { status: "no-route", reason: "snapshot-unavailable" });
  const policy = snapshot();
  policy.projectedAgents!["blocker-advisor-terra"].model = "gpt-6.10-sol";
  assert.deepEqual(await resolveBlockerAdvisor("gpt-6-luna", policy), { status: "no-route", reason: "next-profile-mismatched" });
});


function installedFixture(t: TestContext) {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-advisor-"));
  t.after(() => fs.rmSync(codexHome, { force: true, recursive: true }));
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const source = workingTreeReader(repoRoot);
  const selection = prepareInstallSelection({
    repoRoot, codexHome, refresh: false, catalog: fixtureModelCatalog(),
    git: {
      head: () => "a".repeat(40), assertClean() {},
      workingTree: () => source, at: () => { throw new Error("fixture has no previous selection"); },
    },
  });
  const hookDir = path.join(codexHome, "hooks", "kherep-maestro");
  fs.mkdirSync(hookDir, { recursive: true });
  for (const name of ["cbm-reminder", "dispatch-contract-guard", "blocker-advisor-dispatch"]) {
    copySource(`${name}.mts`, path.join(hookDir, `codex-${name}.mts`));
  }
  fs.copyFileSync(path.join(repoRoot, "claude", "hooks", "lib", "stdin-reader.mts"), path.join(hookDir, "stdin-reader.mts"));
  const policyFile = path.join(codexHome, "hooks", "parity", "capabilities.json");
  fs.mkdirSync(path.dirname(policyFile), { recursive: true });
  fs.writeFileSync(policyFile, selection.snapshotText);
  return { hook: path.join(hookDir, "codex-cbm-reminder.mts"), policyFile, selection };
}

test("the installed hook sibling validates the installer-planned V2 snapshot and profiles", async (t) => {
  const { hook, selection } = installedFixture(t);
  const installed = await import(pathToFileURL(hook).href) as typeof import("./cbm-reminder.mts");
  assert.deepEqual(await installed.resolveBlockerAdvisor("gpt-6-luna", JSON.parse(selection.snapshotText)), {
    status: "ready", agentType: "blocker-advisor-terra", model: "gpt-5.6-terra", reasoningEffort: "medium",
  });
  for (const family of ["terra", "sol", "astra"]) {
    const name = `blocker-advisor-${family}`;
    const output = selection.outputs.find(({ target }) => target === `agents/${name}.toml`);
    assert.ok(output, name);
    assert.match(output.content, /^sandbox_mode = "read-only"$/m);
    if (family === "astra") {
      assert.match(output.content, /report the blocker to the requester/i);
      assert.match(output.content, /Make no tool calls/);
    } else {
      assert.match(output.content, /only permitted tool action is asking the next advisor/i);
      assert.match(output.content, /focused attempt .* genuine blocker/i);
      assert.match(output.content, /empty inherited context/i);
    }
  }
});

function startChild(hook: string, fields: object): string {
  const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", hook], {
    input: JSON.stringify({ hook_event_name: "SubagentStart", ...fields }),
    encoding: "utf8", timeout: 10_000,
    env: {
      CODEX_HOME: path.resolve(path.dirname(hook), "../.."),
      SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(withoutTypeStrippingWarning(run.stderr, 1), "");
  assert.notEqual(run.stdout, "", "SubagentStart emitted no context");
  const { hookSpecificOutput } = JSON.parse(run.stdout);
  assert.equal(hookSpecificOutput.hookEventName, "SubagentStart");
  assert.equal(typeof hookSpecificOutput.additionalContext, "string");
  return hookSpecificOutput.additionalContext;
}

test("native SubagentStart model selects the next advisor in the installed snapshot", (t) => {
  const { hook } = installedFixture(t);
  const routed = startChild(hook, { model: "gpt-6.9-sol", agent_type: "default", requested_model: "gpt-6-luna" });
  assert.match(routed, /Advisor route: \{"agent_type":"blocker-advisor-astra","model":"gpt-6-astra","reasoning_effort":"high"\}/);
  assert.doesNotMatch(routed, /gpt-6-luna|blocker-advisor-terra/);
});

test("a valid advisor row in an inconsistent generation produces only a fixed refusal", (t) => {
  const { hook, policyFile, selection } = installedFixture(t);
  const snapshot = JSON.parse(selection.snapshotText);
  snapshot.modelResolution.agents = snapshot.modelResolution.agents.filter(
    (row: { installedName: string }) => row.installedName !== "blocker-advisor-terra",
  );
  fs.writeFileSync(policyFile, JSON.stringify(snapshot));
  const context = startChild(hook, { model: "gpt-6-luna", agent_type: "default" });
  assert.match(context, /Advisor route unavailable: snapshot-unavailable$/);
  assert.doesNotMatch(context, /Advisor route:|blocker-advisor-terra|generation is inconsistent/);
});

test("an installed child gets a bounded refusal for missing identity or unusable policy", (t) => {
  const { hook, policyFile } = installedFixture(t);
  const missing = startChild(hook, { agent_type: "blocker-advisor-terra", requested_model: "gpt-6-luna", private_fixture: "DO-NOT-COPY" });
  assert.match(missing, /Advisor route unavailable: unknown-effective-model/);
  assert.doesNotMatch(missing, /"agent_type"|DO-NOT-COPY|gpt-6-luna/);
  assert.match(startChild(hook, { model: "gpt-6-astra" }), /Advisor route unavailable: terminal-astra/);
  fs.writeFileSync(policyFile, "synthetic malformed snapshot");
  const malformed = startChild(hook, { model: "gpt-6-luna" });
  assert.match(malformed, /Advisor route unavailable: snapshot-unavailable/);
  assert.doesNotMatch(malformed, /synthetic malformed snapshot/);
});

test("a stale alias cannot substitute a different installed agent for the dedicated advisor", async (t) => {
  const { selection } = installedFixture(t);
  const policy = JSON.parse(selection.snapshotText);
  policy.agents["blocker-advisor-terra"].as = "blocker-advisor-terra";
  assert.equal((await resolveBlockerAdvisor("gpt-6-luna", policy)).status, "ready");
  policy.agents["blocker-advisor-terra"].as = "silent-failure-reviewer";
  assert.deepEqual(await resolveBlockerAdvisor("gpt-6-luna", policy), {
    status: "no-route", reason: "next-profile-mismatched",
  });
});

test("dedicated advisors do not receive discovery hints, and named Astra remains terminal", (t) => {
  const { hook } = installedFixture(t);
  const terminal = startChild(hook, { agent_type: "blocker-advisor-astra", model: "gpt-6-luna" });
  assert.match(terminal, /report .* blocker/i);
  assert.doesNotMatch(terminal, /search_graph|Advisor route|ask for advice/i);
  for (const [family, model, next] of [["terra", "gpt-5.6-terra", "sol"], ["sol", "gpt-6.10-sol", "astra"]]) {
    const context = startChild(hook, { agent_type: "blocker-advisor-" + family, model });
    assert.ok(context.includes('"agent_type":"blocker-advisor-' + next + '"'));
    assert.match(context, /fork_context: false/);
    assert.doesNotMatch(context, /search_graph|Code discovery protocol|take over|approval/i);
  }
  const mismatch = startChild(hook, { agent_type: "blocker-advisor-terra", model: "gpt-6.10-sol" });
  assert.match(mismatch, /Advisor route unavailable: advisor-model-mismatch/);
  assert.doesNotMatch(mismatch, /"agent_type"|search_graph/);
});
