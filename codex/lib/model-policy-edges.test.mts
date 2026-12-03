import assert from "node:assert/strict";
import { test } from "node:test";

import { buildAgentInventory } from "./model-agent-inventory.mts";
import { fixtureModels, policyText } from "./model-policy.fixture.mts";
import { parseUserModelPolicy } from "./model-policy-user.mts";
import {
  buildCatalogSupport, compareGeneration, parseModelPolicy, resolveEffectiveSelections, validateCatalog, validateSupportedPair,
} from "./model-policy.mts";

const digest = "a".repeat(64);
const source = (name: string) => ({ sourcePath: `codex/agents/${name}.md`, sourceProvider: "kherep", installedName: name,
  role: "observer" as const, sourceSha256: digest, securityPolicyDigest: digest, codeBound: false });
const inventory = buildAgentInventory([source("first-observer"), source("second-observer")]);
const policy = parseModelPolicy(policyText);
const support = (models: unknown[] = fixtureModels) => buildCatalogSupport({ complete: true, models });
const user = (text?: string) => parseUserModelPolicy(text, inventory);
const model = (name: string, efforts = ["low", "medium", "high"], id = name) =>
  ({ id, model: name, hidden: false, supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })) });
const base = () => ({ policy, inventory, user: user(), catalog: support() });

test("the policy parser refuses a role without a reasoning setting", () => {
  const lines = policyText.split(/\r?\n/);
  const reasoning = lines.findLastIndex(line => line.startsWith("reasoning"));
  assert.throws(() => parseModelPolicy(lines.filter((_, index) => index !== reasoning).join("\n")), /^Error: Incomplete or unsupported model policy$/);
});

test("the catalog refuses malformed or duplicate reasoning support", () => {
  for (const efforts of [["medium", "medium"], ["unknown"], [{}], ["low", null]]) {
    const entry = { ...model("gpt-6-luna"), supportedReasoningEfforts: efforts.map(row => typeof row === "string" ? { reasoningEffort: row } : row) };
    assert.throws(() => validateCatalog({ complete: true, models: [entry] }), /^Error: Malformed model reasoning support$/, JSON.stringify(efforts));
  }
});

test("generations of different length compare missing parts as zero", () => {
  assert.equal(compareGeneration([6n], [6n, 1n]), -1);
  assert.equal(compareGeneration([6n, 0n], [6n]), 0);
  assert.equal(compareGeneration([7n], [6n, 9n]), 1);
});

test("catalog support refuses unsafe and cross-mapped identities and hashes order-independently", () => {
  assert.throws(() => support([model("inherit")]), /catalog: invalid-catalog-identity/);
  assert.throws(() => support([model("gpt-6-luna", undefined, "__proto__")]), /catalog: invalid-catalog-identity/);
  assert.throws(() => support([model("b", undefined, "a"), model("c", undefined, "b")]), /catalog: ambiguous-catalog-identity/);
  const ordered = support([model("a-model", ["high", "low", "medium"]), model("b-model", ["low"]), { ...model("c-model"), hidden: true }]);
  const shuffled = support([{ ...model("c-model", ["medium", "high", "low"]), hidden: true }, model("b-model", ["low"]), model("a-model", ["medium", "low", "high"])]);
  assert.equal(shuffled.digest, ordered.digest);
  assert.deepEqual(shuffled.supportedModels, ordered.supportedModels);
  assert.deepEqual(ordered.supportedModels["a-model"], ["high", "low", "medium"]);
  assert.equal(ordered.byAlias.has("c-model"), false, "hidden models are never selectable");
});

test("validateSupportedPair names the unsupported model or effort", () => {
  const catalog = support();
  assert.throws(() => validateSupportedPair({ model: "gpt-0-none", effort: "low" }, catalog), /selection: unsupported-model/);
  assert.throws(() => validateSupportedPair({ model: "gpt-6-luna", effort: "ultra" }, catalog), /selection: unsupported-effort/);
  assert.doesNotThrow(() => validateSupportedPair({ model: "gpt-6-luna", effort: "low" }, catalog));
});

test("retained and shipped inputs are validated before they can select a model", () => {
  const roles = (row: object) => new Map([["observer" as const, row as { model: string | null; effort: string | null }]]);
  assert.throws(() => resolveEffectiveSelections({ ...base(), retained: { selectionId: "x", roles: new Map(), agents: new Map() } }),
    /invalid-retained-identity/);
  for (const row of [{ model: "inherit", effort: "low" }, { model: 7, effort: "low" }, { model: "gpt-6-luna", effort: "bogus" }, { model: "gpt-6-luna", effort: 1 }]) {
    assert.throws(() => resolveEffectiveSelections({ ...base(), retained: { selectionId: digest, roles: roles(row), agents: new Map() } }),
      /retained-default-unresolved/, JSON.stringify(row));
  }
  assert.throws(() => resolveEffectiveSelections({ ...base(), retained: { selectionId: digest, roles: roles({ model: "gpt-6-luna", effort: null }), agents: new Map() } }),
    /roles\.observer: unresolved-default-effort/);
  const binding = inventory.agents[0]!.bindingId;
  for (const [id, row] of [["unknown", {}], [binding, { model: "gpt-6-luna", extra: 1 }], [binding, { model: "inherit" }], [binding, { model: 1 }],
    [binding, { effort: "bogus" }], [binding, { effort: 1 }], [binding, null]] as const) {
    assert.throws(() => resolveEffectiveSelections({ ...base(), agentDefaults: new Map([[id, row as never]]) }), /invalid-shipped-agent-default/, JSON.stringify(row));
  }
});

test("the shipped agent defaults digest does not depend on map order", () => {
  const [first, second] = inventory.agents.map(agent => agent.bindingId) as [string, string];
  const a = resolveEffectiveSelections({ ...base(), agentDefaults: new Map([[first, { effort: "low" }], [second, { model: "gpt-6-luna" }]]) });
  const b = resolveEffectiveSelections({ ...base(), agentDefaults: new Map([[second, { model: "gpt-6-luna" }], [first, { effort: "low" }]]) });
  assert.equal(a.agentDefaultsDigest, b.agentDefaultsDigest);
  assert.deepEqual(a.agents.map(agent => agent.effective.effort), ["low", "medium"]);
});

test("an ambiguous or missing family generation leaves the role default unresolved", () => {
  for (const extra of [[model("gpt-6.0-luna")], []]) {
    const catalog = support([...fixtureModels.filter(row => !row.model.endsWith("-luna")), ...extra, ...(extra.length ? [model("gpt-6-luna")] : [])]);
    assert.throws(() => resolveEffectiveSelections({ ...base(), catalog }), /roles\.observer: unresolved-default-model/);
    const explicit = user('{"roles":{"observer":{"model":"gpt-6.10-sol"},"broker":{"model":"gpt-6.10-sol"}}}');
    const result = resolveEffectiveSelections({ ...base(), catalog, user: explicit });
    assert.equal(result.roles.observer.defaultRealization.model, null);
    assert.equal(result.roles.observer.effective.model, "gpt-6.10-sol");
  }
});

test("model metadata cannot be given twice for one model and narrows efforts", () => {
  const outside = model("visible-other", ["medium"], "runtime-alias");
  assert.throws(() => resolveEffectiveSelections({ ...base(), catalog: support([...fixtureModels, outside]),
    user: user('{"models":{"runtime-alias":{"dispatchable":true},"visible-other":{"dispatchable":true}}}') }), /models\.\$key: duplicate-model-metadata/);
  assert.throws(() => resolveEffectiveSelections({ ...base(), user: user('{"models":{"gpt-6-luna":{"efforts":["low"]}}}') }),
    /selection-disabled-by-metadata/);
  const allowed = resolveEffectiveSelections({ ...base(), user: user('{"models":{"gpt-6-luna":{"efforts":["medium"],"dispatchable":true}}}') });
  assert.equal(allowed.roles.observer.effective.model, "gpt-6-luna");
});
