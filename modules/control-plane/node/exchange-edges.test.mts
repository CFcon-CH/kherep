import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { makeEnvelope, parseEnvelope } from "../protocol.mts";
import { blockerDiagnostic } from "../protocol-diagnostics.mts";
import type { MessageDeliverBody } from "../protocol-messages.mts";
import { NodeClient } from "./client.mts";
import { nodePaths, type NodePaths } from "./config.mts";
import {
  deliveryDepth, exchangeOptions, getSent, pollExchange, recordSent, requestDirectory, slotExchangeFile, writeOutbox, writeSlotExchange,
  type OutboxRecord,
} from "./exchange.mts";
import { generateIdentity } from "./identity.mts";
import { DEFAULT_POLICY } from "./policy.mts";

const SELF = "00000000-0000-4000-8000-0000000000aa";
const PEER = "00000000-0000-4000-8000-0000000000cc";
const ID_A = "00000000-0000-4000-8000-0000000000a1";
const REQUEST = "00000000-0000-4000-8000-0000000000d4";
const THREAD = "00000000-0000-4000-8000-0000000000e5";

function tempPaths(t: test.TestContext): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-exchange-edges-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return nodePaths(root);
}

function outbox(paths: NodePaths, extra: Partial<OutboxRecord> = {}): void {
  writeOutbox(paths, { messageId: ID_A, fromSession: "review", to: { nodeId: PEER, session: "build" }, text: "synthetic",
    createdAt: new Date(0).toISOString(), ...extra });
}

async function connected(paths: NodePaths) {
  const client = new NodeClient({
    nodeId: SELF, identity: generateIdentity(), policy: DEFAULT_POLICY,
    handlers: { "node.status": async () => ({}), "runtime.list": async () => [], "session.list": async () => [] },
    facts: () => ({ hostname: "node-a.example.com", os: "linux", arch: "x64", cpus: 1, memoryBytes: 1 }),
    runtimes: async () => [], sessions: async () => [], storeMessage: () => {}, ...exchangeOptions(paths),
  });
  await client.onFrame(JSON.stringify(makeEnvelope("event", { name: "auth.ok" }, 0, 0)));
  return client;
}

const frames = (sent: string[]) => sent.map(frame => { const parsed = parseEnvelope(frame); assert.ok(parsed.ok); return parsed.envelope; });

test("a sent state only moves forward: expiry follows queued only and an error never replaces a known state", t => {
  const paths = tempPaths(t);
  outbox(paths);
  assert.equal(recordSent(paths, ID_A, "accepted", undefined, 1), true);
  assert.equal(recordSent(paths, ID_A, "expired", undefined, 2), true);
  assert.equal(recordSent(paths, ID_A, "error", "late error", 3), true);
  assert.equal(getSent(paths, ID_A)?.state, "accepted");
  assert.equal(getSent(paths, ID_A)?.reason, undefined);
  const queued = tempPaths(t);
  outbox(queued);
  recordSent(queued, ID_A, "queued", undefined, 1);
  recordSent(queued, ID_A, "expired", "deadline", 2);
  assert.deepEqual([getSent(queued, ID_A)?.state, getSent(queued, ID_A)?.reason], ["expired", "deadline"]);
});

test("a queued record keeps the newest diagnostic and refuses an older one", t => {
  const paths = tempPaths(t);
  outbox(paths);
  const first = blockerDiagnostic("runtime-pending", 1_000);
  recordSent(paths, ID_A, "queued", undefined, 1_000, undefined, first);
  assert.deepEqual(getSent(paths, ID_A)?.diagnostic, first);
  recordSent(paths, ID_A, "queued", undefined, 1_500, undefined, blockerDiagnostic("turn-spacing", 500));
  assert.deepEqual(getSent(paths, ID_A)?.diagnostic, first, "an older diagnostic does not replace a newer one");
  const newer = blockerDiagnostic("turn-spacing", 2_000);
  recordSent(paths, ID_A, "error", "fixed error", 2_000, undefined, newer);
  assert.deepEqual(getSent(paths, ID_A)?.diagnostic, newer);
  assert.equal(getSent(paths, ID_A)?.state, "queued");
  assert.equal(getSent(paths, ID_A)?.updatedAt, new Date(2_000).toISOString());
});

test("delivery depth refuses an invalid loop admission and guarded lineage, and uses a valid admission's depth", t => {
  const paths = tempPaths(t);
  const loop = { version: 1, threadId: THREAD, depth: 3, generation: 0, ordinal: 1 };
  assert.equal(deliveryDepth(paths, { loop } as unknown as MessageDeliverBody), 3);
  assert.throws(() => deliveryDepth(paths, { loop: { ...loop, ordinal: 0 } } as unknown as MessageDeliverBody), /invalid loop admission/);
  assert.throws(() => deliveryDepth(paths, { loop: undefined } as unknown as MessageDeliverBody), /invalid loop admission/);
  outbox(paths, { guarded: true });
  recordSent(paths, ID_A, "queued");
  assert.throws(() => deliveryDepth(paths, { inReplyTo: ID_A } as unknown as MessageDeliverBody), /loop-lineage-unavailable/);
  assert.equal(deliveryDepth(paths, {} as unknown as MessageDeliverBody), 0);
});

test("slot exchange keys accept only the fixed kinds and node ids", t => {
  const paths = tempPaths(t);
  assert.equal(path.basename(slotExchangeFile(paths, "address-result", REQUEST)), `address-result-${REQUEST}.json`);
  assert.throws(() => slotExchangeFile(paths, "other", REQUEST), /invalid slot exchange key/);
  assert.throws(() => slotExchangeFile(paths, "address", "../escape"), /invalid slot exchange key/);
});

test("a directory request that cannot be taken fails the round instead of passing as absent", async t => {
  const paths = tempPaths(t);
  const client = await connected(paths);
  requestDirectory(paths);
  fs.rmSync(paths.directoryRequest);
  fs.mkdirSync(path.join(paths.directoryRequest, "occupied"), { recursive: true });
  assert.throws(() => pollExchange(client, paths, new Map(), () => true, 0));
});

test("an address request is sent once, ignored when answered or unrelated, and requeued after a refused send", async t => {
  const paths = tempPaths(t);
  const client = await connected(paths);
  writeSlotExchange(paths, "address", REQUEST, { slot: "codex-mac", requestId: REQUEST });
  fs.writeFileSync(path.join(paths.dir, "slot-exchange", "address-not-a-request.json"), "{}");
  const refused: string[] = [];
  pollExchange(client, paths, new Map(), (frame) => { refused.push(frame); return false; }, 0);
  const sent: string[] = [];
  const inflight = new Map<string, number>();
  pollExchange(client, paths, inflight, (frame) => { sent.push(frame); return true; }, 0);
  const requests = frames(sent).filter(envelope => envelope.type === "directory.get" && (envelope.body as { requestId?: string }).requestId);
  assert.deepEqual(requests.map(envelope => envelope.body), [{ slot: "codex-mac", requestId: REQUEST }]);
  sent.length = 0;
  pollExchange(client, paths, inflight, (frame) => { sent.push(frame); return true; }, 0);
  assert.equal(frames(sent).some(envelope => (envelope.body as { requestId?: string }).requestId === REQUEST), false, "queued once");
  writeSlotExchange(paths, "address-result", REQUEST, { kind: "slot-address", slot: "codex-mac", requestId: REQUEST, error: "unavailable" });
  fs.rmSync(slotExchangeFile(paths, "address", REQUEST));
  pollExchange(client, paths, inflight, () => true, 0);
  writeSlotExchange(paths, "address", REQUEST, { slot: "codex-mac", requestId: REQUEST });
  sent.length = 0;
  pollExchange(client, paths, inflight, (frame) => { sent.push(frame); return true; }, 0);
  assert.equal(frames(sent).some(envelope => (envelope.body as { requestId?: string }).requestId === REQUEST), false,
    "an answered request is not sent again");
});
