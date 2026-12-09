import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  CLAUDE_MCP_CAPABILITY, REMOTE_MCP_CAPABILITY, digestMcpArguments, isMcpInboxRequestBody, isMcpInboxResponseBody, isMcpIntentClaim,
  isMcpCredentialRotateBody, isMcpIntentRegistration, type McpIntentRegistration,
  isCodexActivityStamp, isCodexActivityRegistration,
  isMcpLeadConfirmRequest, isMcpLeadConfirmResponse,
} from "./protocol-mcp.mts";
import { isMcpIntentRegistration as legacyRegistration } from "./test/fixtures/protocol-mcp-pre-lead.mts";

const base = {
  requestId: "30000000-0000-4000-8000-000000000001",
  sessionId: "actual-session",
  callId: "actual-call",
  tool: "sessions",
  argumentsDigest: "a".repeat(64),
} as const;

test("Lead enriched proof is exact, slot-specific and refuses both mixed-version downgrades", () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const queue = { ...base, runtime: "codex", sessionId, threadId: sessionId, tool: "assign_self",
    assignment: { slot: "kherep-lead", turnId: "synthetic-turn" } };
  const native = { sessionId, chatName: "Synthetic original", platform: "darwin", originalMain: true };
  const guarded = { ...queue, assignment: { ...queue.assignment, native: { ...native, leadGuardVersion: 1 } } };
  assert.equal(isMcpIntentRegistration(queue), true);
  assert.equal(isMcpIntentRegistration(guarded), true);assert.equal(legacyRegistration(guarded), false);
  assert.equal(isMcpIntentRegistration({ ...queue, assignment: { ...queue.assignment, native } }), false);
  for (const change of [{ leadGuardVersion: 2 }, { approved: true }, { transcriptPath: "/synthetic/override.jsonl" }]) {
    assert.equal(isMcpIntentRegistration({ ...guarded, assignment: { ...guarded.assignment, native: { ...guarded.assignment.native, ...change } } }), false);
  }
  assert.equal(isMcpIntentRegistration({ ...guarded, assignment: { ...guarded.assignment, slot: "codex-mac" } }), false);
  const request = { nonce: "22222222-2222-4222-8222-222222222222", nodeId: "33333333-3333-4333-8333-333333333333",
    requestId: base.requestId, sessionId, threadId: sessionId, turnId: "synthetic-turn", callId: base.callId, slot: "kherep-lead",
    argumentsDigest: base.argumentsDigest, credentialVersion: 1, leadGuardVersion: 1, expiresAt: 1000 };
  assert.equal(isMcpLeadConfirmRequest(request), true);
  for (const change of [{ nonce: base.requestId }, { slot: "codex-mac" }, { leadGuardVersion: 2 }, { approved: true }, { transcriptPath: "/synthetic" }, { threadId: "foreign" }])
    assert.equal(isMcpLeadConfirmRequest({ ...request, ...change }), false);
  assert.equal(isMcpLeadConfirmResponse({ nonce: request.nonce, allowed: true }), true);
  assert.equal(isMcpLeadConfirmResponse({ nonce: request.nonce, allowed: true, text: "forged" }), false);
  assert.equal(isMcpLeadConfirmResponse({ nonce: request.nonce, allowed: "true" }), false);
});

test("Claude MCP has a separate capability and accepts only native identity without a thread", () => {
  assert.equal(REMOTE_MCP_CAPABILITY, "mcp.messaging.v1");
  assert.equal(CLAUDE_MCP_CAPABILITY, "mcp.messaging.claude.v1");
  assert.equal(isMcpIntentRegistration({ ...base, runtime: "claude-code" }), true);
  assert.equal(isMcpIntentRegistration({ ...base, runtime: "claude-code", threadId: "invented-thread" }), false);
  assert.equal(isMcpIntentRegistration({ ...base, runtime: "claude-code", threadId: undefined }), false);
});

test("MCP intent registration rejects unknown runtimes and unbounded native identifiers", () => {
  assert.equal(isMcpIntentRegistration({ ...base, runtime: "other" }), false);
  for (const invalid of [
    { ...base, runtime: "claude-code", sessionId: "s".repeat(129) },
    { ...base, runtime: "claude-code", callId: "c".repeat(129) },
  ]) assert.equal(isMcpIntentRegistration(invalid), false);

  const codex: McpIntentRegistration = { ...base, runtime: "codex", threadId: "actual-thread" };
  assert.equal(isMcpIntentRegistration(codex), true);
});

test("MCP claims discriminate Codex identity from Claude call-only identity", () => {
  const common = { nodeId: "00000000-0000-4000-8000-0000000000aa", credentialVersion: 1,
    requestId: base.requestId, callId: base.callId, tool: base.tool, argumentsDigest: base.argumentsDigest };
  assert.equal(isMcpIntentClaim({ ...common, runtime: "claude-code" }), true);
  assert.equal(isMcpIntentClaim({ ...common, runtime: "claude-code", sessionId: "forged" }), false);
  assert.equal(isMcpIntentClaim({ ...common, runtime: "claude-code", threadId: "forged" }), false);
  assert.equal(isMcpIntentClaim({ ...common, runtime: "codex", sessionId: base.sessionId, threadId: "actual-thread" }), true);
  assert.equal(isMcpIntentClaim({ ...common, runtime: "codex", sessionId: base.sessionId }), false);
  assert.equal(isMcpIntentClaim({ ...common, runtime: "other" }), false);
});

test("MCP inbox requests default old frames to Codex and accept only known explicit runtimes", () => {
  const request = { requestId: base.requestId, sessionId: base.sessionId, limit: 10 };
  assert.equal(isMcpInboxRequestBody(request), true);
  assert.equal(isMcpInboxRequestBody({ ...request, runtime: "codex" }), true);
  assert.equal(isMcpInboxRequestBody({ ...request, runtime: "claude-code" }), true);
  assert.equal(isMcpInboxRequestBody({ ...request, runtime: "other" }), false);
});

test("MCP argument digests canonicalize nested keys and preserve array order", async () => {
  const first = { z: [true, { y: 2, a: null }], a: "synthetic" };
  const reordered = { a: "synthetic", z: [true, { a: null, y: 2 }] };
  const expected = createHash("sha256").update('{"a":"synthetic","z":[true,{"a":null,"y":2}]}').digest("base64url");
  assert.equal(await digestMcpArguments(first), expected);
  assert.equal(await digestMcpArguments(reordered), expected);
  assert.notEqual(await digestMcpArguments({ ...first, z: [...first.z].reverse() }), expected);
  for (const invalid of [NaN, Infinity, -Infinity]) {
    await assert.rejects(digestMcpArguments({ nested: [invalid] }), /MCP arguments must contain finite numbers/);
  }
});

test("MCP inbox request and response enforce the twenty-item cap", () => {
  const request = { requestId: base.requestId, sessionId: base.sessionId, limit: 20 };
  assert.equal(isMcpInboxRequestBody(request), true);
  assert.equal(isMcpInboxRequestBody({ ...request, limit: 21 }), false);
  assert.equal(isMcpInboxRequestBody({ ...request, reply: true }), false);
  assert.equal(isMcpInboxRequestBody({ ...request, reply: true, messageId: base.requestId }), true);

  const items = Array.from({ length: 21 }, (_, index) => ({
    messageId: `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    from: { nodeId: "operator", session: "synthetic-operator" },
    createdAt: "2026-12-01T12:00:00Z", text: "synthetic message", depth: 0,
  }));
  const response = { requestId: base.requestId, ok: true, items: items.slice(0, 20) };
  assert.equal(isMcpInboxResponseBody(response), true);
  assert.equal(isMcpInboxResponseBody({ ...response, items }), false);
  assert.equal(isMcpInboxResponseBody({ ...response, items: [{ ...items[0], depth: -1 }] }), false);
});


test("Codex activity has strict disjoint local and enrolled full-population forms", () => {
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const intent = { ...base, runtime: "codex", sessionId, threadId: sessionId, tool: "assign_self", assignment: { slot: "codex-mac", turnId: "synthetic-turn" } };
    const local = { kind: "codex-activity-v1", observedAt: 1000, intent };
    assert.equal(isCodexActivityStamp(local), true);
    assert.equal(isMcpIntentRegistration(local), false);
    const enriched = { ...intent, assignment: { ...intent.assignment, native: { sessionId, chatName: "Synthetic original", platform: "darwin", originalMain: true } } };
    const wire = { ...local, intent: enriched, sessions: [{ sessionId, runtime: "codex", kind: "codex", state: "reachable-probable" }], identitySnapshot: { version: 1, generation: 2 } };
    assert.equal(isCodexActivityRegistration(wire), true);
    assert.equal(isCodexActivityStamp(wire), false);
    assert.equal(isMcpIntentRegistration(wire), false);
    assert.equal(legacyRegistration(wire), false);
    for (const changed of [{ ...wire, observedAt: -1 }, { ...wire, observedAt: 1.1 }, { ...wire, observedAt: Number.MAX_SAFE_INTEGER },
        { ...wire, kind: "codex-activity-v2" }, { ...wire, identitySnapshot: undefined }, { ...wire, identitySnapshot: { version: 1, generation: 0 } },
        { ...wire, identitySnapshot: { version: 1, generation: 2, complete: true } }, { ...wire, intent },
        { ...wire, intent: { ...enriched, ttlMs: 60000 } }, { ...wire, intent: { ...enriched, threadId: "foreign" } },
        { ...wire, intent: { ...enriched, assignment: { ...enriched.assignment, slot: "kherep-lead" } } },
        { ...wire, sessions: [...wire.sessions, ...wire.sessions] }, { ...wire, sessions: Array(513).fill(wire.sessions[0]) },
        { ...wire, requestId: base.requestId }, { ...wire, approved: true }])
        assert.equal(isCodexActivityRegistration(changed), false);
    for (const changed of [{ ...local, intent: enriched }, { ...local, observedAt: NaN }, { ...local, native: enriched.assignment.native },
        { ...local, intent: { ...intent, assignment: { ...intent.assignment, native: undefined } } }])
        assert.equal(isCodexActivityStamp(changed), false);
});


test("MCP credential rotation requires a UUID request ID", () => {
  assert.equal(isMcpCredentialRotateBody({ requestId: base.requestId }), true);
  for (const invalid of [null, {}, { requestId: 1 }, { requestId: "not-a-uuid" }]) {
    assert.equal(isMcpCredentialRotateBody(invalid), false);
  }
});

test("MCP inbox success responses require a valid request header", () => {
  const response = { requestId: base.requestId, ok: true, items: [] };
  assert.equal(isMcpInboxResponseBody(response), true);
  for (const invalid of [{ requestId: 1 }, { requestId: "not-a-uuid" }, { ok: "true" }]) {
    assert.equal(isMcpInboxResponseBody({ ...response, ...invalid }), false);
  }
});

test("MCP inbox replies require a UUID for the parent message", () => {
  const item = {
    messageId: "30000000-0000-4000-8000-000000000002",
    from: { nodeId: "30000000-0000-4000-8000-000000000003", session: "synthetic-node" },
    createdAt: "2026-12-01T12:00:00Z", text: "synthetic reply", depth: 1,
    inReplyTo: base.requestId,
  };
  const response = { requestId: base.requestId, ok: true, items: [item] };
  assert.equal(isMcpInboxResponseBody(response), true);
  for (const inReplyTo of [1, "not-a-uuid"]) {
    assert.equal(isMcpInboxResponseBody({ ...response, items: [{ ...item, inReplyTo }] }), false);
  }
});
