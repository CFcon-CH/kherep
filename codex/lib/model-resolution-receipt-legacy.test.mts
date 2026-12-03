import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { buildAgentInventory } from "./model-agent-inventory.mts";
import { fixtureModels, policyText } from "./model-policy.fixture.mts";
import { parseModelPolicy, resolveModels } from "./model-policy.mts";
import { createModelOutputManifest, verifyInstalledModelState } from "./model-resolution-receipt.mts";

// Issue #1116. Guards of V1 migration evidence that model-resolution-receipt.test.mts
// leaves out. Each case re-pins the edited record, so only the named guard refuses it.

const h = "a".repeat(64);
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const inventory = buildAgentInventory([{ sourcePath: "codex/agents/codex-obs.md", sourceProvider: "kherep", installedName: "observer-alias",
  role: "observer", securityPolicyDigest: h, sourceSha256: h, codeBound: false }]);
const binding = inventory.agents[0]!.bindingId;
const actual = [{ target: "agents/observer-alias.toml", kind: "agent-toml" as const, sourceBinding: binding, content: "old agent bytes\n" },
  { target: "hooks/parity/capabilities.json", kind: "dispatch-snapshot" as const, sourceBinding: "dispatch", content: "old snapshot bytes\n" }];

function legacy() {
  const old = { ...resolveModels(parseModelPolicy(policyText), { complete: true, models: fixtureModels }), resolvedAt: "2025-01-01T00:00:00Z" };
  const recorded = { schemaVersion: 1, sourceRevision: "2".repeat(40), policySha256: old.policySha256, catalogSha256: old.catalogSha256,
    resolutionSha256: "", inventoryDigest: inventory.digest,
    outputs: createModelOutputManifest(actual, h, inventory).map(({ selectionId: _id, ...row }) => row) as unknown,
    roleDefaults: Object.fromEntries(Object.entries(old.roles).map(([role, pair]) => [role, { model: pair.model, effort: pair.reasoning }])) as Record<string, unknown>,
    agents: [{ bindingId: binding as unknown, effective: { model: "gpt-6-luna", effort: "medium" as unknown }, defaultRealization: { model: null, effort: null } as unknown }] };
  return { old, recorded };
}
type Legacy = ReturnType<typeof legacy>;
function input(value: Legacy, catalog: unknown = { complete: true, models: fixtureModels }) {
  const resolutionText = JSON.stringify(value.old);
  const evidenceText = JSON.stringify({ ...value.recorded, resolutionSha256: hash(resolutionText) });
  return { kind: "v1" as const, resolutionText, policyText, catalog, inventory, actualOutputs: actual, evidenceText, expectedEvidenceSha256: hash(evidenceText) };
}
function refuses(mutate: (value: Legacy) => void, code: RegExp, catalog?: unknown): void {
  const value = legacy(); mutate(value);
  assert.throws(() => verifyInstalledModelState(input(value, catalog)), code, mutate.toString());
}

test("the unedited V1 record verifies with null and concrete defaults", () => {
  const state = verifyInstalledModelState(input(legacy()));
  assert.equal(state.sourceVersion, 1);
  assert.deepEqual(state.resolution.agents[0]!.effective, { model: "gpt-6-luna", effort: "medium" });
  assert.deepEqual(state.resolution.agents[0]!.defaultRealization, { model: null, effort: null });
});

test("V1 evidence refuses identity, policy and resolution conflicts", () => {
  refuses(value => { value.recorded.schemaVersion = 2; }, /legacy-identity-conflict$/);
  refuses(value => { value.recorded.sourceRevision = "x"; }, /legacy-identity-conflict$/);
  refuses(value => { value.recorded.inventoryDigest = h; }, /legacy-identity-conflict$/);
  refuses(value => { value.old.resolvedAt = "not a date"; }, /legacy-identity-conflict$/);
  refuses(() => undefined, /legacy-policy-conflict$/, { complete: true, models: [] });
  refuses(value => { value.recorded.policySha256 = h; }, /legacy-policy-conflict$/);
  refuses(value => { value.recorded.catalogSha256 = h; }, /legacy-resolution-conflict$/);
  refuses(value => { value.old.roles.root.reasoning = "low"; }, /legacy-resolution-conflict$/);
  refuses(value => { value.old.supportedModels = {}; }, /legacy-resolution-conflict$/);
});

test("V1 evidence refuses malformed outputs and role defaults", () => {
  refuses(value => { value.recorded.outputs = "none"; }, /migration-evidence-insufficient$/);
  refuses(value => { value.recorded.roleDefaults.root = { model: "gpt-0-unknown", effort: "xhigh" }; }, /legacy-default-conflict$/);
  refuses(value => { value.recorded.roleDefaults.root = { model: 7, effort: "xhigh" }; }, /legacy-default-conflict$/);
  refuses(value => { value.recorded.roleDefaults.root = { model: null, effort: "bogus" }; }, /legacy-default-conflict$/);
  refuses(value => { value.recorded.roleDefaults.root = { model: null, effort: 7 }; }, /legacy-default-conflict$/);
  refuses(value => { value.recorded.roleDefaults.root = { model: "gpt-6.10-sol", effort: "low" }; }, /legacy-default-conflict$/);
  refuses(value => { value.recorded.roleDefaults.root = { model: "gpt-6.9-sol", effort: null }; }, /legacy-default-conflict$/);
  refuses(value => { value.recorded.roleDefaults.root = { model: "gpt-6.10-sol", effort: "ultra" }; }, /unsupported-effort$/);
  const state = (() => { const value = legacy(); value.recorded.roleDefaults.root = { model: null, effort: "xhigh" };
    return verifyInstalledModelState(input(value)); })();
  assert.deepEqual(state.resolution.roles.root.defaultRealization, { model: null, effort: "xhigh" });
});

test("V1 evidence refuses malformed agent rows", () => {
  refuses(value => { value.recorded.agents = "none" as never; }, /migration-evidence-insufficient$/);
  refuses(value => { value.recorded.agents[0]!.bindingId = 7; }, /legacy-binding-conflict$/);
  refuses(value => { value.recorded.agents[0]!.bindingId = "kherep:codex/agents/other.md"; }, /legacy-binding-conflict$/);
  refuses(value => { value.recorded.agents[0]!.effective = { model: "gpt-0-unknown", effort: "medium" }; }, /legacy-selection-conflict$/);
  refuses(value => { value.recorded.agents[0]!.effective = { model: "gpt-6-luna", effort: 7 }; }, /legacy-selection-conflict$/);
  refuses(value => { value.recorded.agents[0]!.defaultRealization = { model: "gpt-6-luna", effort: "bogus" }; }, /legacy-default-conflict$/);
});
