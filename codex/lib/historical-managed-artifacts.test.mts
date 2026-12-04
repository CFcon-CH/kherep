import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { canonicalHookArtifact, historicalManagedFragments } from "./historical-managed-artifacts.mts";

const roots = { node: "C:/Fixture/node.exe", contextHook: "C:/Fixture/context.mts", hookDir: "C:/Fixture/hooks" };
function neutralFragment(value: typeof roots): string {
  return `command = ${JSON.stringify([value.node, value.contextHook, path.join(value.hookDir, "neutral.mts")].map((part) => `"${part}"`).join(" "))}`;
}

test("canonicalizes only exact trusted installer arguments across Windows roots and quotes", () => {
  const other = { node: String.raw`D:\Other Space\node.exe`, contextHook: String.raw`D:\Other Space\context.mts`, hookDir: String.raw`D:\Other Space\hooks` };
  assert.equal(canonicalHookArtifact(neutralFragment(roots), roots), canonicalHookArtifact(neutralFragment(other), other));
  const quoted = { ...roots, node: 'C:/Fixture/quote"node.exe' };
  const quotedBytes = neutralFragment(roots).replace(roots.node, String.raw`C:/Fixture/quote\\\"node.exe`);
  assert.notEqual(quotedBytes, neutralFragment(roots));
  assert.equal(canonicalHookArtifact(neutralFragment(roots), roots), canonicalHookArtifact(quotedBytes, quoted));
  assert.notEqual(canonicalHookArtifact(neutralFragment(other), roots), canonicalHookArtifact(neutralFragment(roots), roots));
  assert.notEqual(canonicalHookArtifact(neutralFragment(roots).replace("neutral.mts", "custom.mts"), roots), canonicalHookArtifact(neutralFragment(roots), roots));
  assert.notEqual(canonicalHookArtifact(neutralFragment(roots).replace("context.mts", "context.js"), roots), canonicalHookArtifact(neutralFragment(roots), roots));
});

test("refuses literal normalization markers and unknown complete artifacts", () => {
  assert.throws(() => canonicalHookArtifact('command = "@INSTALL_NODE@"', roots), /Reserved artifact/);
  const unknown = '# Managed Kherep Codex Maestro parity projection.\n\n' + neutralFragment(roots);
  assert.deepEqual(historicalManagedFragments(unknown, roots, { baseline: [""], "previous-nudges": [""], javascript: [""] }), []);
});
