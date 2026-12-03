import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { CodexActivityStamp, McpIntentRegistration } from "../protocol-mcp.mts";
import type { NodeClient } from "./client.mts";
import { nodePaths, type NodePaths } from "./config.mts";
import { pollMcpIntents, readMcpIntentReceipt } from "./mcp-local.mts";

// pollMcpIntents against a stub client: which local intents it reads, drops,
// registers and leaves, without a Worker or a socket.

const WINDOW_MS = 8_000;
const SESSION = "11111111-1111-4111-8111-111111111111";

function fixture(t: test.TestContext): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-mcp-poll-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  fs.mkdirSync(paths.mcpIntents, { recursive: true });
  return paths;
}

const intent = (extra: Partial<McpIntentRegistration> = {}): McpIntentRegistration => ({
  requestId: crypto.randomUUID(), runtime: "claude-code", sessionId: SESSION, callId: "synthetic-call", tool: "sessions",
  argumentsDigest: "A".repeat(43), ...extra } as McpIntentRegistration);

function write(paths: NodePaths, name: string, body: unknown, mtimeMs = Date.now()): string {
  const file = path.join(paths.mcpIntents, name);
  fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  return file;
}
const deadlineOf = (file: string): number => fs.statSync(file).mtimeMs + WINDOW_MS;

type Batch = Parameters<NodeClient["queueCodexActivityBatch"]>[1];
interface Stub { client: NodeClient; registered: string[]; batches: CodexActivityStamp[][]; invalidations: number }
function stub(options: { known?: (pending: McpIntentRegistration[]) => McpIntentRegistration[];
  snapshots?: () => Promise<string[] | null>; authenticated?: boolean; batch?: (stamps: CodexActivityStamp[], io: Batch) => void } = {}): Stub {
  const state: Stub = { registered: [], batches: [], invalidations: 0, client: undefined as unknown as NodeClient };
  state.client = {
    authenticated: options.authenticated ?? true,
    knownMcpIntents: options.known ?? (() => []),
    registerMcpIntent: (body: McpIntentRegistration) => { state.registered.push(body.requestId); return [`frame:${body.requestId}`]; },
    registerMcpAssignment: async () => [],
    sessionsBeforeMcpIntents: options.snapshots ?? (async () => null),
    invalidateSessionsSnapshot: () => { state.invalidations++; },
    queueCodexActivityBatch: (stamps: CodexActivityStamp[], io: Batch) => { state.batches.push(stamps); options.batch?.(stamps, io); },
  } as unknown as NodeClient;
  return state;
}

test("an unauthenticated client reads no intents", async (t) => {
  const paths = fixture(t);
  fs.rmSync(paths.mcpIntents, { recursive: true });
  await pollMcpIntents(stub({ authenticated: false }).client, paths, new Set(), () => true);
  assert.equal(fs.existsSync(paths.mcpIntents), false);
});

test("unreadable, invalid, in-flight and expired intents are skipped or dropped", async (t) => {
  const paths = fixture(t);
  write(paths, "broken.json", "{not json");
  write(paths, "invalid.json", { requestId: "x" });
  const flying = intent();
  write(paths, `${flying.requestId}.json`, flying);
  const old = intent();
  const oldFile = write(paths, `${old.requestId}.json`, old, Date.now() - WINDOW_MS - 1_000);
  const assignment = { runtime: "codex", tool: "assign_self", sessionId: SESSION, threadId: SESSION,
    assignment: { slot: "codex-mac", turnId: "22222222-2222-4222-8222-222222222222" } } as const;
  const stamp = (observedAt: number): CodexActivityStamp => ({ kind: "codex-activity-v1", observedAt,
    intent: intent(assignment as unknown as Partial<McpIntentRegistration>) });
  const stale = stamp(Date.now() - 60_000), future = stamp(Date.now() + 60_000), misnamed = stamp(Date.now());
  const staleFile = write(paths, `${stale.intent.requestId}.json`, stale);
  const futureFile = write(paths, `${future.intent.requestId}.json`, future);
  write(paths, "misnamed.json", misnamed);
  const state = stub();
  await pollMcpIntents(state.client, paths, new Set([flying.requestId]), () => true);
  assert.deepEqual(state.registered, []);
  assert.deepEqual(state.batches, [], "nothing pending ends the poll before the activity batch");
  assert.deepEqual([fs.existsSync(oldFile), fs.existsSync(staleFile), fs.existsSync(futureFile)], [false, false, false]);
  assert.equal(fs.existsSync(path.join(paths.mcpIntents, "broken.json")), true, "an unreadable intent stays for its writer");
});

test("known intents register until a frame fails to leave", async (t) => {
  const paths = fixture(t);
  const first = intent(), second = intent();
  write(paths, `${first.requestId}.json`, first);
  write(paths, `${second.requestId}.json`, second);
  const ordered = [first, second];
  const state = stub({ known: () => ordered });
  const inflight = new Set<string>();
  await pollMcpIntents(state.client, paths, inflight, () => false);
  assert.deepEqual(state.registered, [first.requestId], "the loop stops at the first unsent frame");
  assert.equal(inflight.size, 0);
  await pollMcpIntents(state.client, paths, inflight, () => true);
  assert.deepEqual([...inflight].sort(), [first.requestId, second.requestId].sort());
  assert.equal(state.batches.length, 1);
});

test("unknown intents wait for a session snapshot and register after it is published", async (t) => {
  const paths = fixture(t);
  const body = intent();
  write(paths, `${body.requestId}.json`, body);
  const none = stub();
  await pollMcpIntents(none.client, paths, new Set(), () => true);
  assert.deepEqual(none.registered, [], "no snapshot registers nothing");
  const unsent = stub({ snapshots: async () => ["sessions-frame"] });
  await pollMcpIntents(unsent.client, paths, new Set(), () => false);
  assert.deepEqual([unsent.registered, unsent.invalidations, unsent.batches.length], [[], 1, 0], "an unsent snapshot ends the poll");
  const sent: string[] = [];
  const ready = stub({ snapshots: async () => ["sessions-frame"] });
  const inflight = new Set<string>();
  await pollMcpIntents(ready.client, paths, inflight, frame => { sent.push(frame); return true; });
  assert.deepEqual(sent, ["sessions-frame", `frame:${body.requestId}`]);
  assert.deepEqual([...inflight], [body.requestId]);
});

// The clock is mocked (Date only): the intent's window closes exactly where a stub moves it.
const MOCK_NOW = 1_800_000_000_000;
function expiring(t: test.TestContext, paths: NodePaths): { body: McpIntentRegistration; file: string; deadline: number } {
  t.mock.timers.enable({ apis: ["Date"], now: MOCK_NOW });
  const body = intent();
  const file = write(paths, `${body.requestId}.json`, body, MOCK_NOW - WINDOW_MS + 1_500);
  const deadline = deadlineOf(file);
  assert.ok(Math.abs(deadline - (MOCK_NOW + 1_500)) < 5, "the file keeps the written mtime");
  return { body, file, deadline };
}

test("an unknown intent that expires during the snapshot wait invalidates the snapshot", async (t) => {
  const paths = fixture(t);
  const { body, file, deadline } = expiring(t, paths);
  const state = stub({ snapshots: async () => { t.mock.timers.setTime(deadline + 1); return ["sessions-frame"]; } });
  await pollMcpIntents(state.client, paths, new Set(), () => assert.fail("no frame for an expired intent"));
  assert.equal(state.invalidations, 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(readMcpIntentReceipt(paths, body.requestId), null);
});

test("an intent that expires while its snapshot is sent is dropped before registration", async (t) => {
  const paths = fixture(t);
  const { file, deadline } = expiring(t, paths);
  const state = stub({ snapshots: async () => ["sessions-frame"] });
  const sent: string[] = [];
  await pollMcpIntents(state.client, paths, new Set(), (frame) => {
    sent.push(frame);
    t.mock.timers.setTime(deadline + 1); // the window closes while the snapshot leaves
    return true;
  });
  assert.deepEqual(sent, ["sessions-frame"]);
  assert.deepEqual(state.registered, []);
  assert.equal(state.invalidations, 0);
  assert.equal(fs.existsSync(file), false);
});

test("a fresh activity stamp joins the batch, which rechecks its file and records the outcome", async (t) => {
  const paths = fixture(t);
  const assignment = { runtime: "codex", tool: "assign_self", sessionId: SESSION, threadId: SESSION,
    assignment: { slot: "codex-mac", turnId: "22222222-2222-4222-8222-222222222222" } };
  const stamp: CodexActivityStamp = { kind: "codex-activity-v1", observedAt: Date.now(),
    intent: intent(assignment as unknown as Partial<McpIntentRegistration>) };
  const other: CodexActivityStamp = { ...stamp, intent: { ...stamp.intent, requestId: crypto.randomUUID() } };
  const file = write(paths, `${stamp.intent.requestId}.json`, stamp);
  const inflight = new Set<string>();
  const seen: boolean[] = [];
  const state = stub({ batch: (stamps, io) => {
    assert.deepEqual(stamps, [stamp]);
    seen.push(io.current(stamp), io.current({ ...stamp, observedAt: stamp.observedAt + 1 }), io.current(other));
    io.sent(stamp);
    seen.push(io.current(stamp));
    io.refused(stamp);
  } });
  await pollMcpIntents(state.client, paths, inflight, () => true);
  assert.deepEqual(seen, [true, false, false, false], "only the unchanged, not yet sent stamp is current");
  assert.equal(inflight.size, 0, "a refusal settles the in-flight stamp");
  assert.equal(fs.existsSync(file), false);
  assert.equal(readMcpIntentReceipt(paths, stamp.intent.requestId)?.rejectionCategory, "node_assignment_preparation");
});

test("a known assignment without a prepared frame persists a local negative receipt", async (t) => {
  const paths = fixture(t);
  const body = intent({ runtime: "codex", tool: "assign_self", sessionId: SESSION, threadId: SESSION,
    assignment: { slot: "codex-mac", turnId: "22222222-2222-4222-8222-222222222222" } } as unknown as Partial<McpIntentRegistration>);
  const file = write(paths, `${body.requestId}.json`, body);
  const state = stub({ known: (pending) => pending });
  await pollMcpIntents(state.client, paths, new Set(), () => true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(readMcpIntentReceipt(paths, body.requestId)?.rejectionCategory, "node_assignment_preparation");
});
