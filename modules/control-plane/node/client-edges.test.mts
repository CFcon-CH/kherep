import assert from "node:assert/strict";
import test from "node:test";

import { makeEnvelope, parseEnvelope, type Envelope, type RegisterBody, type SessionInfo } from "../protocol.mts";
import { messageStatusAck } from "../protocol-messages.mts";
import { NodeClient, type ClientOptions } from "./client.mts";
import { generateIdentity } from "./identity.mts";
import { DEFAULT_POLICY, type NodePolicy } from "./policy.mts";
import { attachIdentitySnapshot } from "./session-identity.mts";

// Fail-soft and refusal branches of the node client, each on a client built
// from synthetic options only.

const NODE = "00000000-0000-4000-8000-0000000000aa";
const PEER = "00000000-0000-4000-8000-0000000000bb";
const REQUEST = "30000000-0000-4000-8000-0000000000e1";
const MESSAGE = "40000000-0000-4000-8000-0000000000e1";
const MCP_POLICY: NodePolicy = { ...DEFAULT_POLICY, remoteMcp: { enabled: true } };

const decode = (frames: string[]): Envelope[] => frames.map((frame) => {
  const parsed = parseEnvelope(frame);
  assert.ok(parsed.ok);
  return parsed.envelope;
});
const frame = (type: string, body: unknown): string => JSON.stringify(makeEnvelope(type as never, body as never, 0, 0));

function client(policy: NodePolicy = DEFAULT_POLICY, extra: Partial<ClientOptions> = {}) {
  const log: string[] = [];
  const node = new NodeClient({
    nodeId: NODE, identity: generateIdentity(), policy,
    handlers: { "node.status": async () => ({}), "runtime.list": async () => [], "session.list": async () => [] },
    facts: () => ({ hostname: "node-a.example.com", os: "linux", arch: "x64", cpus: 1, memoryBytes: 1 }),
    runtimes: async () => [], sessions: async () => [], storeMessage: () => {}, log: (line) => { log.push(line); }, ...extra,
  });
  return { node, log };
}

async function authed(policy?: NodePolicy, extra: Partial<ClientOptions> = {}) {
  const ctx = client(policy, extra);
  await ctx.node.onFrame(frame("event", { name: "auth.ok" }));
  return ctx;
}

const watermarkEvent = (requestId: string, generation: number) =>
  frame("event", { name: "identity.publication.watermark", version: 1, requestId, generation });

test("invalid identity publication advertisements do not authenticate or register the node", async () => {
  const { node, log } = client();
  for (const [nodeId, identityPublication] of [[NODE, 2], [PEER, 1]]) {
    assert.deepEqual(await node.onFrame(frame("event", { name: "auth.ok", nodeId, identityPublication })), []);
    assert.equal(node.authenticated, false);
    assert.equal(node.canPublishSessions(), false);
  }
  assert.deepEqual(log, ["kherep-node: identity-watermark-unavailable", "kherep-node: identity-watermark-unavailable"]);
});

test("only a current, correlated watermark releases a versioned snapshot", async () => {
  const snapshot: SessionInfo[] = [];
  attachIdentitySnapshot(snapshot, 42);
  const { node, log } = client(DEFAULT_POLICY, { sessions: async () => snapshot });
  const auth = frame("event", { name: "auth.ok", nodeId: NODE, identityPublication: 1 });
  const replies = decode(await node.onFrame(auth));
  const registration = replies.find(message => message.type === "register")?.body as RegisterBody;
  const requestId = registration.identityPublication?.requestId;
  assert.ok(requestId);
  assert.equal(replies.some(message => message.type === "sessions.snapshot"), false);
  assert.deepEqual(await node.onFrame(watermarkEvent(REQUEST, 41)), []);
  assert.deepEqual(await node.onFrame(watermarkEvent(requestId, 41), false), []);
  assert.deepEqual(await node.onFrame(watermarkEvent(requestId, 0)), []);
  assert.deepEqual(await node.onFrame(watermarkEvent(requestId, 0)), []);
  assert.deepEqual(log, ["kherep-node: identity-watermark-invalid"]);
  assert.equal(node.identityPublicationWatermark, undefined);
  assert.equal(node.canPublishSessions(), false);

  const released = decode(await node.onFrame(watermarkEvent(requestId, 41)));
  assert.equal(node.identityPublicationWatermark, 41);
  assert.deepEqual(released.map(message => [message.type, message.body]), [
    ["sessions.snapshot", { sessions: [], identitySnapshot: { version: 1, generation: 42 } }],
  ]);
});

test("a deferred watermark admits publication without running session discovery on the frame", async () => {
  const rows: SessionInfo[] = [];
  attachIdentitySnapshot(rows, 42);
  let discoveries = 0;
  const { node } = client(DEFAULT_POLICY, {
    deferInitialSessions: true,
    sessions: async () => { discoveries++; return rows; },
  });
  const replies = decode(await node.onFrame(frame("event", { name: "auth.ok", nodeId: NODE, identityPublication: 1 })));
  const registration = replies.find(message => message.type === "register")?.body as RegisterBody;
  const requestId = registration.identityPublication?.requestId;
  assert.ok(requestId);
  assert.equal(replies.some(message => message.type === "sessions.snapshot"), false);
  assert.deepEqual(await node.sessionsSnapshot(), []);
  assert.equal(discoveries, 0);

  assert.deepEqual(await node.onFrame(watermarkEvent(requestId, 41)), []);
  assert.equal(node.canPublishSessions(), true);
  assert.equal(node.identityPublicationWatermark, 41);
  assert.equal(discoveries, 0);

  const published = decode(await node.sessionsSnapshot());
  assert.equal(discoveries, 1);
  assert.deepEqual(published.map(message => [message.type, message.body]), [
    ["sessions.snapshot", { sessions: [], identitySnapshot: { version: 1, generation: 42 } }],
  ]);
});

test("an expired watermark cannot release publication and its hold is reported once", async () => {
  let now = 1_000;
  const { node, log } = client(DEFAULT_POLICY, { now: () => now });
  const replies = decode(await node.onFrame(frame("event", { name: "auth.ok", nodeId: NODE, identityPublication: 1 })));
  const registration = replies.find(message => message.type === "register")?.body as RegisterBody;
  const requestId = registration.identityPublication?.requestId;
  assert.ok(requestId);
  now += 30_000;
  assert.deepEqual(await node.onFrame(watermarkEvent(requestId, 41)), []);
  assert.equal(node.canPublishSessions(), false);
  assert.equal(node.canPublishSessions(), false);
  assert.equal(node.identityPublicationWatermark, undefined);
  assert.deepEqual(log, ["kherep-node: identity-watermark-unavailable"]);
});

test("a throwing storage readiness probe reports a storage fault and keeps the client usable", async () => {
  let faults = 0;
  const { node } = client(DEFAULT_POLICY, { bindingStorageReady: () => { throw new Error("synthetic storage failure"); },
    bindingStorageFault: () => { faults++; } });
  assert.ok(faults >= 1);
  assert.deepEqual(await node.onFrame(frame("event", { name: "auth.ok" })).then(decode).then(f => f[0]?.type), "register");
});

test("an authenticated task-control result receipt reaches its callback", async () => {
  const receipts: unknown[] = [];
  const { node } = await authed(DEFAULT_POLICY, { taskControlResultReceipt: (body) => { receipts.push(body); } });
  const body = { name: "task.control.result.receipt", operationId: REQUEST, storedState: "succeeded" };
  assert.deepEqual(await node.onFrame(frame("event", body)), []);
  assert.deepEqual(receipts, [body]);
});

test("an MCP inbox request answers a failed or missing local reader with a refusal", async () => {
  const request = frame("mcp.inbox.request", { requestId: REQUEST, sessionId: "session-a", limit: 5 });
  const failing = await authed(MCP_POLICY, { readMcpInbox: () => { throw new Error("synthetic read failure"); } });
  assert.deepEqual(decode(await failing.node.onFrame(request))[0]?.body,
    { requestId: REQUEST, ok: false, error: "local inbox read failed" });
  const missing = await authed(MCP_POLICY);
  assert.deepEqual(decode(await missing.node.onFrame(request))[0]?.body,
    { requestId: REQUEST, ok: false, error: "local inbox reader is unavailable" });
  const claude = frame("mcp.inbox.request", { requestId: REQUEST, sessionId: "session-a", limit: 5, runtime: "claude-code" });
  assert.deepEqual(await missing.node.onFrame(claude), [], "the Claude runtime needs its own opt-in");
});

test("an error frame without a message id is logged and a frame type without a handler is ignored", async () => {
  const { node, log } = await authed();
  assert.deepEqual(await node.onFrame(frame("error", { error: "frame too large" })), []);
  assert.deepEqual(await node.onFrame(frame("error", { error: "synthetic rejection" })), []);
  assert.deepEqual(log.filter(line => line.includes("control plane rejected a frame")).length, 2);
  assert.deepEqual(await node.onFrame(frame("sessions.snapshot", { sessions: [] })), []);
});

test("an unreadable local session listing still lets the policy decide a delivery", async () => {
  const stored: string[] = [];
  const policy: NodePolicy = { ...DEFAULT_POLICY, messaging: { accept: [{ session: "review", from: [PEER] }] } };
  const { node } = await authed(policy, { localSessions: () => { throw new Error("synthetic listing failure"); },
    storeMessage: (body) => { stored.push(body.messageId); } });
  const delivery = frame("message.deliver", { messageId: MESSAGE, from: { nodeId: PEER, session: "s-a" }, toSession: "review",
    text: "synthetic", createdAt: new Date(0).toISOString() });
  assert.deepEqual(decode(await node.onFrame(delivery)).map(e => e.body), [{ messageId: MESSAGE, state: "accepted" }]);
  assert.deepEqual(stored, [MESSAGE]);
});

test("an allowed command without a handler or with invalid arguments fails after its ack", async () => {
  const { node } = await authed(DEFAULT_POLICY, { handlers: { "node.status": async () => ({}) } as ClientOptions["handlers"] });
  const command = (seq: number, name: string, args?: unknown) =>
    JSON.stringify(makeEnvelope("command", { commandId: `c${seq}`, command: name, ...(args === undefined ? {} : { args }) }, seq, 0, `c${seq}`));
  const missing = decode(await node.onFrame(command(1, "runtime.list")));
  assert.deepEqual(missing.map(e => e.type), ["command.ack", "command.result"]);
  assert.match(JSON.stringify(missing[1]?.body), /command not supported/);
  const invalid = decode(await node.onFrame(command(2, "node.status", { unexpected: true })));
  assert.deepEqual(invalid.map(e => e.type), ["command.ack", "command.result"]);
  assert.match(JSON.stringify(invalid[1]?.body), /invalid command arguments/);
});

test("a failing session listing during a Claude slot publication is logged and settles the work", async () => {
  const { node, log } = await authed(DEFAULT_POLICY, { recordClaudeHook: () => true,
    sessions: async () => { throw new Error("synthetic listing failure"); } });
  const now = Date.now();
  let done = 0;
  node.enqueueSlotSelection({ slot: "claude-mac", sessionId: "60000000-0000-4000-8000-0000000000e1",
    promptId: "70000000-0000-4000-8000-0000000000e1", requestId: "80000000-0000-4000-8000-0000000000e1",
    observedAt: now - 1_000, expiresAt: now + 20_000 }, () => assert.fail("no snapshot without a listing"), () => { done++; });
  for (let i = 0; i < 50 && done === 0; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, 1);
  assert.ok(log.includes("kherep-node: Claude slot publication unconfirmed"));
});

test("an enabled remote MCP without a stored credential marks the registration for a credential rotation", async () => {
  let present = true;
  const { node } = await authed(MCP_POLICY, { mcpCredentialPresent: () => present });
  node.registrationSent();
  assert.deepEqual(await node.refreshPolicy(MCP_POLICY), [], "nothing to publish while the credential is stored");
  present = false;
  const frames = decode(await node.refreshPolicy(MCP_POLICY));
  assert.ok(frames.length > 0, "the registration is published again");
});

test("failed session discovery preserves the last announced snapshot and does not start MCP publication", async () => {
  const initial: SessionInfo[] = [{ sessionId: "session-a", runtime: "codex", state: "running" }];
  let rows = initial, discoveryFails = false, publicationAttempts = 0;
  const { node, log } = client(MCP_POLICY, { sessions: async () => {
    if (discoveryFails) throw new Error("synthetic listing failure");
    return rows;
  } });
  const first = decode(await node.onFrame(frame("event", { name: "auth.ok" })));
  assert.deepEqual(first.find(entry => entry.type === "sessions.snapshot")?.body, { sessions: initial });

  discoveryFails = true;
  assert.deepEqual(await node.sessionsSnapshot(), []);
  assert.equal(await node.sessionsBeforeMcpIntents(async () => { publicationAttempts++; return true; }), null);
  assert.equal(publicationAttempts, 0);
  assert.deepEqual(log, [
    "kherep-node: session listing failed, snapshot skipped: synthetic listing failure",
    "kherep-node: native session discovery failed, registration skipped: synthetic listing failure",
  ]);

  discoveryFails = false;
  assert.deepEqual(await node.sessionsSnapshot(), [], "recovery with unchanged sessions needs no duplicate snapshot");
  rows = [];
  const recovered = decode(await node.sessionsSnapshot());
  assert.deepEqual(recovered.map(entry => ({ type: entry.type, body: entry.body })), [
    { type: "sessions.snapshot", body: { sessions: [] } },
  ]);
});

test("a malformed final message status reaches neither local storage nor the Worker acknowledgement lane", async () => {
  const updates: unknown[] = [];
  const { node } = await authed(DEFAULT_POLICY, { sentUpdate: (messageId, state) => updates.push({ messageId, state }) });
  assert.deepEqual(await node.onFrame(frame("message.status", { messageId: "invalid", state: "delivered" })), []);
  assert.deepEqual(updates, []);
  const valid = { messageId: MESSAGE, state: "delivered" };
  const acknowledgements = decode(await node.onFrame(frame("message.status", valid)));
  assert.deepEqual(updates, [valid]);
  assert.deepEqual(acknowledgements.map(entry => ({ type: entry.type, body: entry.body })), [
    { type: "event", body: messageStatusAck(MESSAGE, "delivered") },
  ]);
});
