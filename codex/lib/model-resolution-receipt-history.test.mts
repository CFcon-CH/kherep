import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { renderAgent } from "./component-render.mts";
import { buildAgentInventory } from "./model-agent-inventory.mts";
import { planModelSelection } from "./model-install-state.mts";
import { fixtureModels, policyText } from "./model-policy.fixture.mts";
import { parseUserModelPolicy } from "./model-policy-user.mts";
import { buildCatalogSupport, parseModelPolicy, resolveEffectiveSelections, type EffectiveResolutionV2 } from "./model-policy.mts";
import {
  createModelResolutionReceipt, createObserverModelOverlay, dispatchModelSelection, modelEvidenceDigest, modelSelectionId,
  observerOverlaySnapshot, verifyInstalledModelState, verifyObserverModelOverlay, type ObserverOverlayAuthority, type ReceiptEvidence,
} from "./model-resolution-receipt.mts";

// Issue #1116. Guards of persisted V2 receipts and observer overlays that
// model-resolution-receipt.test.mts leaves out. Each mutation is re-pinned, so
// the byte pin passes and the named structural guard must refuse it.

const h = "a".repeat(64);
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const inventory = buildAgentInventory([{ sourcePath: "codex/agents/codex-obs.md", sourceProvider: "kherep", installedName: "observer-alias",
  role: "observer", securityPolicyDigest: h, sourceSha256: h, codeBound: false }]);
const context = { sourceRevision: "1".repeat(40), previousSelectionId: null, supportSource: "fresh-catalog" as const };
const catalog = () => buildCatalogSupport({ complete: true, models: fixtureModels });
const render = (current: EffectiveResolutionV2, id: string) => [...current.agents.map(agent => ({ target: `agents/${agent.installedName}.toml`,
  kind: "agent-toml" as const, sourceBinding: agent.bindingId, content: renderAgent(agent.installedName, "Synthetic public instructions",
    { model: agent.effective.model, reasoning: agent.effective.effort, sandbox: "read-only" }) })),
{ target: "hooks/parity/capabilities.json", kind: "dispatch-snapshot" as const, sourceBinding: "dispatch", content: JSON.stringify(dispatchModelSelection(current, id)) }];

function fresh() {
  const e: ReceiptEvidence = { context, policyText, inventory, catalog: catalog(), user: parseUserModelPolicy(undefined, inventory),
    capturedAt: null, runtimeVersion: null, collectorVersion: null };
  const resolution = resolveEffectiveSelections({ policy: parseModelPolicy(policyText), inventory, catalog: e.catalog, user: e.user });
  const actual = render(resolution, modelSelectionId(resolution, context)), receipt = createModelResolutionReceipt(e, actual), text = JSON.stringify(receipt);
  const state = verifyInstalledModelState({ kind: "v2", receiptText: text, expectedReceiptSha256: hash(text), evidence: { sourceRevision: context.sourceRevision, policyText, inventory }, actualOutputs: actual });
  return { receipt, actual, state };
}
// A V2 receipt whose migration attests the fresh receipt as its predecessor.
function successor() {
  const f = fresh(), sourceRevision = "2".repeat(40);
  const plan = planModelSelection({ intent: "apply", sourceRevision, policyText, inventory, existing: f.state, currentOutputs: f.actual,
    userText: undefined, catalog: catalog(), supportSource: "fresh-catalog", capturedAt: null, runtimeVersion: null, collectorVersion: null, renderOutputs: render });
  return { receipt: plan.receipt, actual: render(plan.receipt.resolution, plan.selectionId), evidence: { sourceRevision, policyText, inventory } };
}
type Receipt = ReturnType<typeof fresh>["receipt"];
function refuses(start: { receipt: Receipt; actual: ReturnType<typeof render>; evidence?: { sourceRevision: string; policyText: string; inventory: typeof inventory } },
  mutate: (copy: Receipt & Record<string, unknown>) => void, code: RegExp): void {
  const copy = structuredClone(start.receipt) as Receipt & Record<string, unknown>; mutate(copy);
  const text = JSON.stringify(copy);
  assert.throws(() => verifyInstalledModelState({ kind: "v2", receiptText: text, expectedReceiptSha256: hash(text),
    evidence: start.evidence ?? { sourceRevision: context.sourceRevision, policyText, inventory }, actualOutputs: start.actual }), code, mutate.toString());
}

test("a persisted receipt refuses invalid versions, capture metadata and support sources", () => {
  const f = fresh();
  for (const [mutate, code] of [
    [(c: Receipt) => { c.schemaVersion = 1 as 2; }, /invalid-receipt-version$/],
    [(c: Receipt) => { c.persistenceVersion = 2 as 1; }, /invalid-receipt-version$/],
    [(c: Receipt) => { c.selectionId = "x"; }, /invalid-receipt-version$/],
    [(c: Receipt) => { c.catalog.capturedAt = "not a date"; c.catalog.captureStatus = "KNOWN"; }, /invalid-catalog-capture$/],
    [(c: Receipt) => { c.catalog.capturedAt = 7 as unknown as string; c.catalog.captureStatus = "KNOWN"; }, /invalid-catalog-capture$/],
    [(c: Receipt) => { c.catalog.runtimeVersion = { value: "two words", status: "KNOWN" }; }, /invalid-runtime-version$/],
    [(c: Receipt) => { c.catalog.collectorVersion = { value: 7 as unknown as string, status: "KNOWN" }; }, /invalid-runtime-version$/],
    [(c: Receipt) => { c.catalog.collectorVersion = { value: null, status: "KNOWN" }; }, /invalid-runtime-version$/],
    [(c: Receipt) => { c.inputs.supportSource = "verified-snapshot"; }, /snapshot-catalog-conflict$/],
    [(c: Receipt) => { c.migration = null as never; }, /invalid-migration-record$/],
    [(c: Receipt) => { c.inputs.previousSelectionId = h; }, /invalid-migration-record$/],
  ] as const) refuses(f, mutate, code);
});

test("a persisted receipt refuses a user identity that does not describe its snapshot", () => {
  const f = fresh();
  const roles = { observer: { effort: "high" } }, semantic = parseUserModelPolicy(JSON.stringify({ roles }), inventory).semanticSha256;
  for (const [mutate, code] of [
    [(c: Receipt) => { c.inputs.user.identity.present = "yes" as unknown as boolean; }, /invalid-user-identity$/],
    [(c: Receipt) => { c.inputs.user.identity.semanticSha256 = "x"; }, /invalid-user-identity$/],
    [(c: Receipt) => { c.inputs.user.identity.present = true; }, /invalid-user-identity$/],
    [(c: Receipt) => { c.inputs.user.identity.byteSha256 = h; }, /invalid-user-identity$/],
    [(c: Receipt) => { c.inputs.user.identity.semanticSha256 = h; }, /user-identity-conflict$/],
    [(c: Receipt) => { c.inputs.user.snapshot.roles = roles; c.inputs.user.identity.semanticSha256 = semantic; }, /user-identity-conflict$/],
    [(c: Receipt) => { (c.inputs.user.snapshot as unknown as Record<string, unknown>).extra = {}; }, /invalid-user-snapshot$/],
  ] as const) refuses(f, mutate, code);
});

test("a persisted predecessor migration refuses malformed overlays, retained values and catalog links", () => {
  const s = successor();
  assert.equal(s.receipt.migration.kind, "predecessor");
  type Migration = Extract<Receipt["migration"], { kind: "predecessor" }>;
  const migration = (mutate: (m: Migration) => void) => (c: Receipt) => mutate(c.migration as Migration);
  for (const [mutate, code] of [
    [migration(m => { m.sourceVersion = 3 as 2; }), /invalid-migration-record$/],
    [migration(m => { m.sourceRevision = "x"; }), /invalid-migration-record$/],
    [migration(m => { m.oldCatalogSha256 = h; }), /invalid-migration-record$/],
    [migration(m => { m.overlays = "none" as never; }), /invalid-migration-overlay$/],
    [migration(m => { m.overlays = [{ overlayId: h, evidenceSha256: m.evidenceSha256 }, { overlayId: h, evidenceSha256: m.evidenceSha256 }]; }), /invalid-migration-overlay$/],
    [migration(m => { m.overlays = [{ overlayId: "x", evidenceSha256: m.evidenceSha256 }]; }), /invalid-migration-overlay$/],
    [migration(m => { m.overlays = [{ overlayId: h, evidenceSha256: h }]; }), /invalid-migration-overlay$/],
    [migration(m => { m.originEvidenceSha256 = h; }), /invalid-migration-overlay$/],
    [migration(m => { m.retainedValues.agents = "none" as never; }), /invalid-retained-agents$/],
    [migration(m => { m.retainedValues.roles.observer!.effective.model = "inherit"; }), /invalid-retained-selection$/],
    [migration(m => { m.retainedValues.roles.observer!.effective.model = "__proto__"; }), /invalid-retained-selection$/],
    [migration(m => { m.retainedValues.roles.observer!.effective.model = "bad model"; }), /invalid-retained-selection$/],
    [migration(m => { m.retainedValues.roles.observer!.effective.effort = null as never; }), /invalid-retained-selection$/],
    [migration(m => { m.retainedValues.roles.observer!.provenance.model.origin = "operator" as never; }), /invalid-retained-provenance$/],
    [migration(m => { m.retainedValues.roles.observer!.provenance.model.inputKey = "roles.observer.color"; }), /invalid-retained-provenance$/],
    [(c: Receipt) => { c.inputs.supportSource = "verified-snapshot"; (c.migration as Migration).catalogSupportDigest = h; (c.migration as Migration).oldCatalogSha256 = h; },
      /snapshot-catalog-conflict$/],
  ] as const) refuses(s, mutate, code);
  const nullable = structuredClone(s.receipt) as Receipt;
  (nullable.migration as Migration).retainedValues.roles.observer!.defaultRealization = { model: null, effort: null };
  assert.throws(() => verifyInstalledModelState({ kind: "v2", receiptText: JSON.stringify(nullable), expectedReceiptSha256: hash(JSON.stringify(nullable)),
    evidence: s.evidence, actualOutputs: s.actual }), /roles\.observer: unresolved-default-model$/, "a null default is well formed but cannot be replayed");
});

function overlayCase() {
  const f = fresh(), agent = f.state.resolution.agents[0]!;
  const updated = { ...f.actual[0]!, content: f.actual[0]!.content.replace("Synthetic public instructions", "Updated public instructions") };
  const authority: ObserverOverlayAuthority = { bindingId: agent.bindingId, sourceAgentId: "codex-obs", sourcePath: agent.sourcePath,
    sourceProvider: agent.sourceProvider, installedName: agent.installedName, role: "observer", securityPolicyDigest: agent.securityPolicyDigest,
    sourceRevision: "3".repeat(40), sourceSha256: hash("public source"), expectedObserverSha256: hash(updated.content) };
  const next = [updated, { ...f.actual[1]!, content: observerOverlaySnapshot(f.actual[1]!.content, f.state, authority) }];
  return { ...f, authority, next };
}

test("observer overlays refuse non-object snapshots, wrong bytes and drifted predecessor snapshots", () => {
  const o = overlayCase();
  assert.throws(() => observerOverlaySnapshot("[]", o.state, o.authority), /snapshot-generation-conflict$/);
  const build = (change: object = {}) => createObserverModelOverlay({ base: o.state, authority: o.authority, predecessorOutputs: o.actual, outputs: o.next, ...change });
  assert.throws(() => build({ authority: { ...o.authority, expectedObserverSha256: h } }), /overlay-output-conflict$/);
  assert.throws(() => build({ outputs: [o.next[0]!, o.actual[1]!] }), /overlay-generation-conflict$/);
  const overlay = build(), text = JSON.stringify(overlay);
  assert.throws(() => verifyObserverModelOverlay({ base: o.state, authority: o.authority, predecessorOutputs: o.actual, outputs: o.next,
    overlayText: text, expectedOverlaySha256: "x" }), /overlay-byte-conflict$/);
  const composed = verifyObserverModelOverlay({ base: o.state, authority: o.authority, predecessorOutputs: o.actual, outputs: o.next, overlayText: text, expectedOverlaySha256: hash(text) });
  const drifted = JSON.stringify({ ...JSON.parse(o.next[1]!.content), unrelated: "changed" });
  assert.throws(() => observerOverlaySnapshot(drifted, composed, o.authority), /overlay-generation-conflict$/);
  assert.equal(JSON.parse(observerOverlaySnapshot(o.next[1]!.content, composed, o.authority)).modelSelectionOverlay.baseSelectionId, o.state.selectionId);
});

test("a persisted overlay refuses a forged or invalid overlay identity", () => {
  const o = overlayCase(), overlay = createObserverModelOverlay({ base: o.state, authority: o.authority, predecessorOutputs: o.actual, outputs: o.next });
  const read = (copy: typeof overlay) => {
    const text = JSON.stringify(copy);
    return verifyInstalledModelState({ kind: "v2", receiptText: JSON.stringify(o.receipt), expectedReceiptSha256: hash(JSON.stringify(o.receipt)),
      evidence: { sourceRevision: context.sourceRevision, policyText, inventory }, actualOutputs: o.next, overlay: { authority: o.authority, overlayText: text, expectedOverlaySha256: hash(text) } });
  };
  assert.equal(read(overlay).recognizedOverlays.length, 1);
  for (const mutate of [
    (copy: typeof overlay) => { copy.identity.overlayId = "x"; },
    (copy: typeof overlay) => { copy.identity.overlayId = h; },
    (copy: typeof overlay) => { copy.identity.predecessorOutputsDigest = "x"; },
    (copy: typeof overlay) => {
      copy.identity.predecessorEvidenceSha256 = h;
      const { overlayId: _old, ...payload } = copy.identity;
      copy.identity.overlayId = modelEvidenceDigest(payload);
    },
  ]) {
    const copy = structuredClone(overlay); mutate(copy);
    assert.throws(() => read(copy), /model-receipt: overlay-generation-conflict$/, mutate.toString());
  }
});
