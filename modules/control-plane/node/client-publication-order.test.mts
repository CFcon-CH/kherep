import assert from "node:assert/strict";
import test from "node:test";

import { makeEnvelope, parseEnvelope, type ClaudeSlotSelection, type RegisterBody, type SessionInfo } from "../protocol.mts";
import { NodeClient, type ClientOptions } from "./client.mts";
import { generateIdentity } from "./identity.mts";
import { DEFAULT_POLICY } from "./policy.mts";
import { attachIdentitySnapshot } from "./session-identity.mts";

const NODE = "00000000-0000-4000-8000-0000000000aa";
const ACTOR = "11111111-1111-4111-8111-111111111111";
const NOW = 1_000;
const event = (body: object) => JSON.stringify(makeEnvelope("event", body, 0, 0));
const watermark = (requestId: string, generation: number | null) =>
  event({ name: "identity.publication.watermark", version: 1, requestId, generation });

function decode(frames: string[]) {
  return frames.map(frame => {
    const parsed = parseEnvelope(frame);
    assert.ok(parsed.ok);
    return parsed.envelope;
  });
}

function fixture(options: Partial<ClientOptions> = {}) {
  return new NodeClient({
    nodeId: NODE, identity: generateIdentity(), policy: DEFAULT_POLICY,
    handlers: { "node.status": async () => ({}), "runtime.list": async () => [], "session.list": async () => [] },
    facts: () => ({ hostname: "synthetic.example.invalid", os: "linux", arch: "x64", cpus: 1, memoryBytes: 1 }),
    runtimes: async () => [], sessions: async () => [], deferInitialSessions: true, now: () => NOW,
    storeMessage: () => assert.fail("unexpected message delivery"), ...options,
  });
}

async function register(client: NodeClient): Promise<string> {
  const frames = decode(await client.onFrame(event({ name: "auth.ok", nodeId: NODE, identityPublication: 1 })));
  assert.deepEqual(frames.map(frame => frame.type), ["register", "directory.get"]);
  const publication = (frames[0].body as RegisterBody).identityPublication;
  assert.ok(publication);
  assert.equal(publication.version, 1);
  return publication.requestId;
}

function publishedRows(generation: number): SessionInfo[] {
  const rows: SessionInfo[] = [{ sessionId: ACTOR, runtime: "claude-code", state: "running" }];
  attachIdentitySnapshot(rows, generation);
  return rows;
}

test("a current null registration watermark releases the first generation-one snapshot", async () => {
  const rows = publishedRows(1);
  let listings = 0;
  const client = fixture({ sessions: async () => { listings++; return rows; } });
  const requestId = await register(client);

  assert.equal(client.identityPublicationWatermark, undefined);
  assert.deepEqual(await client.sessionsSnapshot(), []);
  assert.equal(listings, 0);

  assert.deepEqual(await client.onFrame(watermark(requestId, null)), []);
  assert.equal(client.identityPublicationWatermark, null);
  assert.equal(client.canPublishSessions(), true);
  assert.equal(listings, 0);

  const first = decode(await client.sessionsSnapshot());
  assert.equal(listings, 1);
  assert.deepEqual(first.map(({ type, body }) => [type, body]), [
    ["sessions.snapshot", { sessions: rows, identitySnapshot: { version: 1, generation: 1 } }],
  ]);
});

test("a current slot selection settles without sending until the first ordinary snapshot", async () => {
  const rows = publishedRows(8);
  const queued: (() => Promise<void>)[] = [];
  let hookCalls = 0;
  let settled = 0;
  const client = fixture({
    sessions: async () => rows,
    recordClaudeHook: () => { hookCalls++; return true; },
    enqueueSlotWork: work => queued.push(work),
  });
  const requestId = await register(client);
  assert.deepEqual(await client.onFrame(watermark(requestId, 7)), []);
  assert.equal(client.canPublishSessions(), true);

  const selection: ClaudeSlotSelection = {
    slot: "claude-mac", sessionId: ACTOR,
    requestId: "10000000-0000-4000-8000-000000000007", promptId: "10000000-0000-4000-8000-000000000008",
    observedAt: NOW, expiresAt: NOW + 20_000,
  };
  const outgoing: string[] = [];
  const enqueue = async () => {
    client.enqueueSlotSelection(selection, frame => { outgoing.push(frame); return true; }, () => { settled++; });
    assert.equal(queued.length, 1);
    await queued.shift()!();
  };

  await enqueue();
  assert.deepEqual(outgoing, []);
  assert.equal(settled, 1);
  assert.equal(hookCalls, 0);

  const initial = decode(await client.sessionsSnapshot());
  assert.deepEqual(initial.map(({ type, body }) => [type, body]), [
    ["sessions.snapshot", { sessions: rows, identitySnapshot: { version: 1, generation: 8 } }],
  ]);

  await enqueue();
  assert.equal(settled, 2);
  assert.equal(hookCalls, 1);
  assert.deepEqual(decode(outgoing).map(({ type, body }) => [type, body]), [
    ["sessions.snapshot", { sessions: rows, identitySnapshot: { version: 1, generation: 8 }, slotSelection: selection }],
  ]);
});
