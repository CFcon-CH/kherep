import assert from "node:assert/strict";
import type { SpawnSyncReturns } from "node:child_process";
import { test } from "node:test";

import { combine, INTENT_PHASE, judge, render } from "./hook-adapter-verdict.mts";

function child(fields: Partial<SpawnSyncReturns<string>>): SpawnSyncReturns<string> {
  return { status: 0, signal: null, output: [], pid: 1, stdout: "", stderr: "", ...fields };
}

const request = { label: "synthetic request" };
const id = "12345678-1234-4234-8234-123456789012";
const guard = "synthetic-intent.mts";
const event = (fields: object) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...fields } });

test("intent judge admits only an unchanged input with the one added request ID", () => {
  const updatedInput = { ...request, requestId: id };
  const accepted = judge(guard, child({ stdout: event({ permissionDecision: "allow", updatedInput }) }),
    1200, INTENT_PHASE, request);
  assert.deepEqual(JSON.parse(render(combine([accepted]))), {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput },
  });
  const cases = [
    [{ permissionDecision: "allow" }, "allow without updatedInput"],
    [{ permissionDecision: "allow", updatedInput: { ...request, requestId: "invalid" } }, "requestId is not a UUID"],
    [{ permissionDecision: "allow", updatedInput: { ...updatedInput, label: "changed" } }, "updatedInput is not tool_input plus requestId"],
    [{ permissionDecision: "deny", updatedInput }, "invalid field updatedInput"],
    [{ permissionDecision: "ask" }, "asked for confirmation"],
    [{}, "no permissionDecision"],
  ] as const;
  for (const [fields, fragment] of cases) {
    const verdict = judge(guard, child({ stdout: event(fields) }), 1200, INTENT_PHASE, request);
    assert.equal(verdict.decision, "deny");
    assert.equal(verdict.broken, false);
    assert.ok(verdict.reason.includes(fragment), verdict.reason);
    assert.equal(verdict.updated, undefined);
  }
});

test("combining conflicting input rewrites blocks the call and never emits either rewrite", () => {
  const first = { decision: "allow", reason: "", updated: { ...request, requestId: id } } as const;
  const second = { ...first, updated: { ...request, requestId: "12345678-1234-4234-8234-123456789013" } };
  const verdict = combine([first, second]);
  assert.equal(verdict?.decision, "deny");
  assert.equal(verdict?.broken, false);
  assert.match(verdict?.reason ?? "", /conflicting rewrites/);
  assert.doesNotMatch(render(verdict), /updatedInput|synthetic request|12345678/);
});

test("process error takes precedence over a partial decision and omits error details", () => {
  const partial = event({ permissionDecision: "allow" });
  const cases = [
    ["ETIMEDOUT", "timed out after 1.2 s"], ["ENOBUFS", "output exceeded the 1 MiB buffer"],
    ["EACCES", "spawn failed (EACCES)"],
  ] as const;
  for (const [code, diagnostic] of cases) {
    const verdict = judge("synthetic-guard.mts", child({
      stdout: partial, stderr: "synthetic stderr", error: Object.assign(new Error("synthetic process detail"), { code }),
    }), 1200, "pre", {});
    assert.equal(verdict.decision, "deny");
    assert.equal(verdict.broken, true);
    assert.ok(verdict.reason.includes(diagnostic), verdict.reason);
    assert.doesNotMatch(render(verdict), /synthetic stderr|synthetic process detail/);
  }
});
