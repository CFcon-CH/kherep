import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { buildAgentInventory } from "./model-agent-inventory.mts";
import { fixtureModels, policyText } from "./model-policy.fixture.mts";
import { parseUserModelPolicy } from "./model-policy-user.mts";
import { buildCatalogSupport, parseModelPolicy, resolveEffectiveSelections } from "./model-policy.mts";
import {
  createModelOutputManifest, createModelResolutionReceipt, dispatchModelSelection, modelEvidenceDigest, modelSelectionId,
  verifyInstalledModelState, verifyModelOutputManifest, type ReceiptEvidence,
} from "./model-resolution-receipt.mts";

// Issue #1116. Guards of the selection identity, output manifest and receipt
// creation that model-resolution-receipt.test.mts leaves out.

const h = "a".repeat(64);
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const inventory = buildAgentInventory([{ sourcePath: "codex/agents/codex-obs.md", sourceProvider: "kherep", installedName: "observer-alias",
  role: "observer", securityPolicyDigest: h, sourceSha256: h, codeBound: false }]);
const context = { sourceRevision: "1".repeat(40), previousSelectionId: null, supportSource: "fresh-catalog" as const };
const binding = inventory.agents[0]!.bindingId;
const agentRow = (content = "x") => ({ target: "agents/observer-alias.toml", kind: "agent-toml" as const, sourceBinding: binding, content });
const snapshotRow = (content = "x") => ({ target: "hooks/parity/capabilities.json", kind: "dispatch-snapshot" as const, sourceBinding: "dispatch", content });

function evidence(): ReceiptEvidence {
  return { context, policyText, inventory, catalog: buildCatalogSupport({ complete: true, models: fixtureModels }),
    user: parseUserModelPolicy(undefined, inventory), capturedAt: null, runtimeVersion: null, collectorVersion: null };
}
const resolution = () => resolveEffectiveSelections({ policy: parseModelPolicy(policyText), inventory,
  catalog: buildCatalogSupport({ complete: true, models: fixtureModels }), user: parseUserModelPolicy(undefined, inventory) });
function rendered(agentContent?: string) {
  const current = resolution(), id = modelSelectionId(current, context), agent = current.agents[0]!;
  return [agentRow(agentContent ?? `name = ${JSON.stringify(agent.installedName)}\nmodel = ${JSON.stringify(agent.effective.model)}\nmodel_reasoning_effort = ${JSON.stringify(agent.effective.effort)}\n`),
    snapshotRow(JSON.stringify(dispatchModelSelection(current, id)))];
}

test("evidence digests refuse values without one canonical JSON form", () => {
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  let deep: unknown = 0; for (let index = 0; index < 34; index++) deep = [deep];
  for (const [value, code] of [[undefined, "invalid-canonical-value"], [{ a: undefined }, "invalid-canonical-value"], [Number.NaN, "invalid-canonical-value"],
    [Infinity, "invalid-canonical-value"], [() => 1, "invalid-canonical-value"], [cyclic, "invalid-canonical-value"], [new Date(0), "invalid-canonical-object"],
    [new Map(), "invalid-canonical-object"], [deep, "identity-depth"]] as const) {
    assert.throws(() => modelEvidenceDigest(value), new RegExp(`model-receipt: ${code}$`), String(code));
  }
  assert.equal(modelEvidenceDigest(Object.assign(Object.create(null), { b: 1, a: [true, null, "x"] })), modelEvidenceDigest({ a: [true, null, "x"], b: 1 }));
  const shared = { x: 1 };
  assert.doesNotThrow(() => modelEvidenceDigest([shared, shared]), "a repeated, non-cyclic object is canonical");
});

test("selection identity refuses invalid contexts and resolutions", () => {
  const current = resolution();
  for (const change of [{ sourceRevision: "short" }, { sourceRevision: 1 }, { previousSelectionId: "x" }, { supportSource: "cache" }]) {
    assert.throws(() => modelSelectionId(current, { ...context, ...change } as typeof context), /model-receipt: invalid-selection-context$/, JSON.stringify(change));
  }
  for (const change of [{ schemaVersion: 1 }, { policySha256: "x" }, { inventoryDigest: "x" }, { catalogDigest: "x" }, { agentDefaultsDigest: "x" }]) {
    assert.throws(() => modelSelectionId({ ...current, ...change } as typeof current, context), /model-receipt: invalid-selection-identity$/, JSON.stringify(change));
  }
  assert.throws(() => dispatchModelSelection(current, "x"), /model-receipt: invalid-selection-identity$/);
});

test("output manifests refuse invalid generations, bytes and identities and sort by target", () => {
  assert.throws(() => createModelOutputManifest([agentRow(), snapshotRow()], "x", inventory), /invalid-output-generation$/);
  assert.throws(() => createModelOutputManifest("rows" as never, h, inventory), /invalid-output-generation$/);
  assert.throws(() => createModelOutputManifest(Array.from({ length: 514 }, snapshotRow), h, inventory), /invalid-output-generation$/);
  assert.throws(() => createModelOutputManifest([agentRow(7 as never), snapshotRow()], h, inventory), /invalid-output-bytes$/);
  assert.throws(() => createModelOutputManifest([agentRow("x".repeat(1_048_577)), snapshotRow()], h, inventory), /invalid-output-bytes$/);
  assert.throws(() => createModelOutputManifest([agentRow(), { ...snapshotRow(), sourceBinding: "other" }], h, inventory), /output-binding-conflict$/);
  assert.throws(() => createModelOutputManifest([agentRow(), snapshotRow(), { ...agentRow(), target: "agents/extra.toml" }], h, inventory), /output-binding-conflict$/);
  const manifest = createModelOutputManifest([snapshotRow(), agentRow()], h, inventory);
  assert.deepEqual(manifest.map(row => row.target), ["agents/observer-alias.toml", "hooks/parity/capabilities.json"]);
  const reversed = [...manifest].reverse();
  verifyModelOutputManifest(reversed, [agentRow(), snapshotRow()], h, inventory);
  assert.throws(() => verifyModelOutputManifest("rows" as never, [agentRow(), snapshotRow()], h, inventory), /invalid-output-manifest$/);
  for (const change of [{ target: 1 }, { sourceBinding: 1 }, { kind: "other" }, { sha256: "x" }, { selectionId: "b".repeat(64) }]) {
    assert.throws(() => verifyModelOutputManifest([{ ...manifest[0]!, ...change } as never, manifest[1]!], [agentRow(), snapshotRow()], h, inventory),
      /output-conflict$/, JSON.stringify(change));
  }
  assert.throws(() => verifyModelOutputManifest([manifest[0]!, { ...manifest[0]!, target: manifest[0]!.target.toUpperCase() }], [agentRow(), snapshotRow()], h, inventory),
    /output-conflict$/);
});

test("receipt creation refuses forged trusted evidence and invalid capture metadata", () => {
  const actual = rendered();
  const create = (change: Partial<ReceiptEvidence>) => () => createModelResolutionReceipt({ ...evidence(), ...change }, actual);
  assert.throws(create({ catalog: { ...evidence().catalog, digest: h } }), /trusted-evidence-conflict$/);
  assert.throws(create({ context: { ...context, previousSelectionId: h } }), /previous-selection-conflict$/);
  assert.throws(create({ context: { ...context, supportSource: "verified-snapshot" } }), /snapshot-catalog-conflict$/);
  assert.throws(create({ retained: { selectionId: h, roles: new Map(), agents: new Map() }, context: { ...context, previousSelectionId: h } }),
    /migration-evidence-required$/);
  for (const capturedAt of ["not a date", 7 as unknown as string]) assert.throws(create({ capturedAt }), /invalid-catalog-capture$/);
  for (const change of [{ runtimeVersion: "two words" }, { collectorVersion: "x".repeat(101) }, { runtimeVersion: 1 as unknown as string }]) {
    assert.throws(create(change), /invalid-runtime-version$/, JSON.stringify(change));
  }
  const known = createModelResolutionReceipt({ ...evidence(), capturedAt: "2026-01-01T00:00:00Z", runtimeVersion: "1.2.3", collectorVersion: "c-1", refresh: true }, actual);
  assert.deepEqual([known.catalog.captureStatus, known.catalog.runtimeVersion, known.catalog.collectorVersion, known.inputs.refresh],
    ["KNOWN", { value: "1.2.3", status: "KNOWN" }, { value: "c-1", status: "KNOWN" }, true]);
  const text = JSON.stringify(known);
  assert.equal(verifyInstalledModelState({ kind: "v2", receiptText: text, expectedReceiptSha256: hash(text),
    evidence: { sourceRevision: context.sourceRevision, policyText, inventory }, actualOutputs: actual }).selectionId, known.selectionId);
});

test("rendered agent and snapshot bytes must certify the selected pair", () => {
  const actual = rendered(), agent = resolution().agents[0]!;
  const line = (key: string, value: string) => `${key} = ${value}\n`;
  const base = line("name", JSON.stringify(agent.installedName)) + line("model", JSON.stringify(agent.effective.model));
  const effort = line("model_reasoning_effort", JSON.stringify(agent.effective.effort));
  for (const content of [
    base + line("model_reasoning_effort", '"\\q"'),
    base + line("model_reasoning_effort", '"\\u006dedium"'),
    base + effort + line("description", '"\\ud800"'),
    base,
    line("name", '"other"') + line("model", JSON.stringify(agent.effective.model)) + effort,
    base.replace(agent.effective.model, "gpt-6-astra") + effort,
  ]) {
    assert.throws(() => createModelResolutionReceipt(evidence(), [agentRow(content), actual[1]!]), /agent-generation-conflict$/, content);
  }
  for (const content of ["[]", JSON.stringify({ ...JSON.parse(actual[1]!.content), projectedAgents: {} })]) {
    assert.throws(() => createModelResolutionReceipt(evidence(), [actual[0]!, snapshotRow(content)]), /snapshot-generation-conflict$/, content);
  }
  assert.doesNotThrow(() => createModelResolutionReceipt(evidence(), [agentRow(`\r\n${base}${effort}`), actual[1]!]), "blank lines and CRLF are accepted");
});

test("installed state verification refuses an unknown evidence kind", () => {
  assert.throws(() => verifyInstalledModelState({ kind: "v3" } as never), /model-receipt: invalid-installed-kind$/);
});
