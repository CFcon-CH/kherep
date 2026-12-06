import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { makeEnvelope, MAX_FRAME_BYTES, parseEnvelope, type ClaudeSlotResult, type ClaudeSlotSelection, type Envelope, type MessageType, type SessionInfo } from "../protocol.mts";
import type { McpIntentRegistration, McpLeadConfirmRequest } from "../protocol-mcp.mts";
import { NodeClient, type ClientOptions } from "./client.mts";
import { generateIdentity } from "./identity.mts";
import { readNativeMcpAssignment } from "./mcp-assignment.mts";
import { DEFAULT_POLICY } from "./policy.mts";
import { attachIdentitySnapshot } from "./session-identity.mts";

const nodeId = "00000000-0000-4000-8000-0000000000aa";
const sessionId = "11111111-1111-4111-8111-111111111111";
const id = (n: number) => `10000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const raw = (type: MessageType, body: object, seq = 0) => JSON.stringify(makeEnvelope(type, body, seq, 0));
const decode = (frames: string[]): Envelope[] => frames.map(frame => {
  const parsed = parseEnvelope(frame);
  assert.ok(parsed.ok);
  return parsed.envelope;
});

function fixture(extra: Partial<ClientOptions> = {}): NodeClient {
  return new NodeClient({ nodeId, identity: generateIdentity(), policy: DEFAULT_POLICY,
    handlers: { "node.status": async () => ({ ready: true }), "runtime.list": async () => [], "session.list": async () => [] },
    facts: () => ({ hostname: "synthetic.example.invalid", os: "linux", arch: "x64", cpus: 1, memoryBytes: 1 }),
    runtimes: async () => [], sessions: async () => [], storeMessage: () => assert.fail("unexpected message delivery"), ...extra });
}

test("slot address lookups preserve pending requests at capacity and ignore expired or replayed results", async () => {
  let now = 1_000;
  const results: unknown[] = [];
  const client = fixture({ now: () => now, slotAddressResult: body => results.push(body) });
  const request = (n: number) => ({ requestId: id(n), slot: "kherep-lead" as const });
  const result = (n: number) => ({ ...request(n), kind: "slot-address", address: { nodeId, session: sessionId } });

  assert.deepEqual(client.slotAddressRequest(request(0)), []);
  await client.onFrame(raw("event", { name: "auth.ok" }));
  for (let n = 0; n < 128; n++) assert.equal(client.slotAddressRequest(request(n)).length, 1);
  assert.deepEqual(client.slotAddressRequest(request(128)), []);

  await client.onFrame(raw("directory", result(0)));
  await client.onFrame(raw("directory", result(0)));
  assert.deepEqual(results, [result(0)]);
  assert.equal(client.slotAddressRequest(request(128)).length, 1);

  now += 10_000;
  await client.onFrame(raw("directory", result(1)));
  assert.deepEqual(results, [result(0)]);
  const [next] = decode(client.slotAddressRequest(request(129)));
  assert.equal(next?.type, "directory.get");
  assert.deepEqual(next?.body, request(129));
  await client.onFrame(raw("directory", result(129)));
  assert.deepEqual(results, [result(0), result(129)]);
});

test("task-control callback failure is logged and a subsequent command still receives a result", async () => {
  const events: string[] = [];
  const client = fixture({ taskControlExecute: async () => { throw new Error("synthetic storage failure"); },
    log: line => events.push(line) });
  await client.onFrame(raw("event", { name: "auth.ok" }));
  assert.deepEqual(await client.onFrame(raw("event", { name: "task.control.execute", operationId: id(1), requestId: id(2),
    taskId: id(3), action: "status", ownerNodeId: id(4), targetNodeId: nodeId, runtime: "codex",
    origin: { kind: "source-request", sourceRequestId: id(5) }, grantVersion: 1 })), []);
  assert.deepEqual(events, [`kherep-node: could not execute task control ${id(1)}: synthetic storage failure`]);
  const frames = decode(await client.onFrame(raw("command", { commandId: id(6), command: "node.status" }, 1)));
  assert.deepEqual(frames.map(frame => frame.type), ["command.ack", "command.result"]);
  assert.deepEqual(frames[1]?.body, { commandId: id(6), ok: true, result: { ready: true } });
});

test("an MCP snapshot is withheld when publication is cancelled or the connection closes after discovery", async () => {
  const client = fixture({ policy: { ...DEFAULT_POLICY, remoteMcp: { enabled: true } }, deferInitialSessions: true });
  const auth = raw("event", { name: "auth.ok" });
  await client.onFrame(auth);
  assert.equal(await client.sessionsBeforeMcpIntents(async () => false), null);
  assert.equal(await client.sessionsBeforeMcpIntents(async () => { client.connectionClosed(); return true; }), null);
  await client.onFrame(auth);
  const frames = await client.sessionsBeforeMcpIntents(async () => true);
  assert.ok(frames);
  const [snapshot] = decode(frames);
  assert.equal(snapshot?.type, "sessions.snapshot");
  assert.deepEqual(snapshot?.body, { sessions: [] });
});

function leadHome(t: test.TestContext): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-client-lead-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const turnId = id(3), dir = path.join(home, "sessions", "2026", "11", "08");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-synthetic-${sessionId}.jsonl`), [
    { type: "session_meta", payload: { id: sessionId, originator: "Codex Desktop", source: "vscode" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId, root_turn_id: turnId,
      turn_attribution: { turn_id: turnId, turn_trigger: "user" } } },
    { type: "response_item", metadata: { user_input_order: 1 }, payload: { type: "message", role: "user",
      content: [{ type: "input_text", text: "Du bist ab sofort Kherep-Lead." }], internal_chat_message_metadata_passthrough: {
        turn_id: turnId, content_item_kinds: ["user.text"], content_item_metadata: [{ provenance: { type: "user" } }],
      } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  fs.writeFileSync(path.join(home, "session_index.jsonl"), `${JSON.stringify({ id: sessionId, thread_name: "Synthetic Lead",
    updated_at: "2026-11-08T00:00:00.000Z" })}\n`);
  return home;
}

test("Lead registration never publishes when either native identity read fails", async t => {
  const home = leadHome(t), turnId = id(3);
  let reads = 0, failAt = 1;
  const client = fixture({ policy: { ...DEFAULT_POLICY, remoteMcp: { enabled: true } },
    sessions: async () => [{ sessionId, runtime: "codex", state: "running" }],
    assignmentIdentity: async (id, context) => {
      if (++reads === failAt) throw new Error("synthetic native source unavailable");
      return readNativeMcpAssignment(home, id, context);
    } });
  await client.onFrame(raw("event", { name: "auth.ok" }));
  const intent: McpIntentRegistration = { requestId: id(1), runtime: "codex", sessionId, threadId: sessionId,
    callId: id(2), tool: "assign_self", argumentsDigest: "a".repeat(64), assignment: { slot: "kherep-lead", turnId } };

  assert.deepEqual(await client.registerMcpAssignment(intent), []);
  assert.equal(reads, 1);
  failAt = 3;
  assert.deepEqual(await client.registerMcpAssignment(intent), []);
  assert.equal(reads, 3);
  const [registered] = decode(await client.registerMcpAssignment(intent));
  assert.equal(registered?.type, "mcp.intent.register");
  assert.deepEqual((registered?.body as McpIntentRegistration).assignment?.native,
    { sessionId, chatName: "Synthetic Lead", platform: "darwin", originalMain: true, leadGuardVersion: 1 });
});

test("Lead confirmation denies a failed fresh identity read and forgets an admission refused by the Worker", async t => {
  const home = leadHome(t);
  let reads = 0, readerFails = false;
  const now = 1_000;
  const client = fixture({
    now: () => now, policy: { ...DEFAULT_POLICY, remoteMcp: { enabled: true } },
    sessions: async () => [{ sessionId, runtime: "codex", state: "running" }],
    assignmentIdentity: async (id, context) => {
      reads++;
      if (readerFails) throw new Error("synthetic native reader failure");
      return readNativeMcpAssignment(home, id, context);
    },
  });
  await client.onFrame(raw("event", { name: "auth.ok" }));
  const intent: McpIntentRegistration = { requestId: id(1), runtime: "codex", sessionId, threadId: sessionId,
    callId: id(2), tool: "assign_self", argumentsDigest: "a".repeat(64), assignment: { slot: "kherep-lead", turnId: id(3) } };

  assert.deepEqual(await client.registerMcpAssignment(intent, async () => false), []);
  assert.equal(reads, 1, "cancellation does not re-read native evidence to publish");
  const registration = decode(await client.registerMcpAssignment(intent));
  assert.equal(registration[0]?.type, "mcp.intent.register");
  assert.equal(reads, 3);
  await client.onFrame(raw("mcp.intent.receipt", { requestId: intent.requestId, ok: true, expiresAt: now + 5_000, version: 1 }));

  const confirm = async (nonce: string) => {
    const request: McpLeadConfirmRequest = {
      nonce, nodeId, requestId: intent.requestId, sessionId, threadId: sessionId, turnId: id(3),
      callId: intent.callId, slot: "kherep-lead", argumentsDigest: intent.argumentsDigest,
      credentialVersion: 1, leadGuardVersion: 1, expiresAt: now + 4_000,
    };
    const frames = decode(await client.onFrame(raw("mcp.lead.confirm.request", request)));
    assert.deepEqual(frames.map(frame => frame.type), ["mcp.lead.confirm.response"]);
    return frames[0]?.body;
  };
  readerFails = true;
  assert.deepEqual(await confirm(id(4)), { nonce: id(4), allowed: false });
  assert.equal(reads, 4);

  readerFails = false;
  assert.deepEqual(await confirm(id(5)), { nonce: id(5), allowed: true });
  assert.equal(reads, 5);

  await client.onFrame(raw("mcp.intent.receipt", { requestId: intent.requestId, ok: false, error: "synthetic Worker refusal" }));
  assert.deepEqual(await confirm(id(6)), { nonce: id(6), allowed: false });
  assert.equal(reads, 5, "a refused admission must not reach the native reader");
});

async function slotPublication() {
  let now = 1_000, settled = 0;
  const claimant: SessionInfo = { sessionId, runtime: "claude-code", state: "running" };
  let rows = [claimant];
  let list = async () => rows;
  attachIdentitySnapshot(rows, 1);
  const work: (() => Promise<void>)[] = [];
  const receipts: ClaudeSlotResult[] = [];
  const client = fixture({
    now: () => now, deferInitialSessions: true, sessions: () => list(),
    recordClaudeHook: () => true, enqueueSlotWork: run => work.push(run),
    slotSelectionResult: result => receipts.push(result),
  });
  await client.onFrame(raw("event", { name: "auth.ok" }));

  const selection = (n: number): ClaudeSlotSelection => ({
    slot: "claude-mac", sessionId, requestId: id(n), promptId: id(n + 1_000), observedAt: now, expiresAt: now + 20_000,
  });
  const publish = async (request: ClaudeSlotSelection, sent = true) => {
    const frames: string[] = [];
    client.enqueueSlotSelection(request, frame => { frames.push(frame); return sent; }, () => { settled++; });
    const run = work.shift();
    assert.ok(run);
    await run();
    return decode(frames);
  };
  const result = (request: ClaudeSlotSelection): ClaudeSlotResult => ({
    kind: "slot-selection", requestId: request.requestId, slot: request.slot, outcome: "assigned", revision: 1,
  });
  return {
    claimant, selection, publish, receipts, result,
    receive: (receipt: ClaudeSlotResult) => client.onFrame(raw("event", receipt)),
    advanceTo: (at: number) => { now = at; },
    rows: (next: SessionInfo[]) => { rows = next; attachIdentitySnapshot(rows, 1); },
    list: (next: typeof list) => { list = next; },
    settled: () => settled,
  };
}

test("a Claude slot receipt cannot settle an unsent selection or consume a different slot's pending request", async () => {
  const f = await slotPublication();
  const selection = f.selection(1), result = f.result(selection);
  const [unsent] = await f.publish(selection, false);
  assert.ok(unsent);
  assert.equal(unsent.type, "sessions.snapshot");
  assert.deepEqual(unsent.body, { sessions: [f.claimant], identitySnapshot: { version: 1, generation: 1 }, slotSelection: selection });
  await f.receive(result);
  assert.deepEqual(f.receipts, []);

  const retry = await f.publish(selection);
  assert.deepEqual(retry.map(frame => frame.body), [unsent.body]);
  await f.receive({ ...result, slot: "claude-windows" });
  assert.deepEqual(f.receipts, []);
  await f.receive(result);
  await f.receive(result);
  assert.deepEqual(f.receipts, [result]);
  assert.equal(f.settled(), 2);
});

test("Claude slot publication defers at capacity and prunes expired pending selections before sending again", async () => {
  const f = await slotPublication();
  const oldest = f.selection(1);
  assert.equal((await f.publish(oldest)).length, 1);
  for (let n = 2; n <= 128; n++) assert.equal((await f.publish(f.selection(n))).length, 1);
  const deferred = f.selection(129);
  assert.deepEqual(await f.publish(deferred), []);
  await f.receive(f.result(deferred));
  assert.deepEqual(f.receipts, []);

  f.advanceTo(oldest.expiresAt);
  const fresh = f.selection(130);
  assert.equal((await f.publish(fresh)).length, 1);
  await f.receive(f.result(oldest));
  assert.deepEqual(f.receipts, []);
  await f.receive(f.result(fresh));
  assert.deepEqual(f.receipts, [f.result(fresh)]);
  assert.equal(f.settled(), 130);
});

test("Claude slot publication withholds the whole selection when its complete snapshot cannot fit", async () => {
  const f = await slotPublication();
  const selection = f.selection(1);
  const rows: SessionInfo[] = [f.claimant, ...Array.from({ length: 500 }, (_, n): SessionInfo => ({
    sessionId: id(n + 2_000), runtime: "claude-code", state: "unknown", title: "synthetic session ".repeat(10),
  }))];
  assert.ok(Buffer.byteLength(JSON.stringify(rows)) > MAX_FRAME_BYTES);
  f.rows(rows);
  assert.deepEqual(await f.publish(selection), []);
  await f.receive(f.result(selection));
  assert.deepEqual(f.receipts, []);

  f.rows([f.claimant]);
  assert.equal((await f.publish(selection)).length, 1);
  await f.receive(f.result(selection));
  assert.deepEqual(f.receipts, [f.result(selection)]);
  assert.equal(f.settled(), 2);
});

test("a Claude slot selection that expires while listing sessions finishes without publication", async () => {
  const f = await slotPublication();
  const selection = f.selection(1);
  f.list(async () => {
    f.advanceTo(selection.expiresAt);
    const rows = [f.claimant];
    attachIdentitySnapshot(rows, 1);
    return rows;
  });
  assert.deepEqual(await f.publish(selection), []);
  await f.receive(f.result(selection));
  assert.deepEqual(f.receipts, []);
  assert.equal(f.settled(), 1);
});
