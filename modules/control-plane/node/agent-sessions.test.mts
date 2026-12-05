import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AGENT_ACTIVE_MS, agentSessionStatuses, agentStatusesAll, deregisterAgentSession, deregisterAgentSessionAny,
  dirOf, findAgentSession, heartbeatAgentSession, heartbeatAgentSessionAny, isAgentName, isAgentSessionFresh,
  isAgentSessionFreshAny, isAgentSessionId, isRuntimeLabel, listAgentSessions, listAllAgentSessions,
  readAgentSession, registerAgentSession,
} from "./agent-sessions.mts";
import { nodePaths, type NodePaths } from "./config.mts";
import { writeJsonAtomic } from "./inbox.mts";

// Issue #1156: the generic runtime adapter. The record in agent-sessions/ (or
// bionic-sessions/ for the bionic label) is the identity proof; KHEREP_AGENT_SESSION_ID
// only names it (agent-sessions.mts).
const NOW = Date.UTC(2026, 10, 1, 9);

function setup(t: test.TestContext): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-agent-sessions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return nodePaths(root);
}

const file = (paths: NodePaths, id: string): string => path.join(paths.agentSessions, `${id}.json`);
const bionicFile = (paths: NodePaths, id: string): string => path.join(paths.bionicSessions, `${id}.json`);
const iso = (ms: number): string => new Date(ms).toISOString();

test("register creates a UUIDv4 record with its runtime, and the file is the identity proof", (t) => {
  const paths = setup(t);
  const record = registerAgentSession(paths, "unsloth", undefined, NOW);
  assert.match(record.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(record.runtime, "unsloth");
  assert.equal(record.name, "unsloth");
  assert.equal(record.source, "adapter");
  assert.equal(record.registeredAt, iso(NOW));
  assert.equal(record.lastSeen, iso(NOW));
  const stored = JSON.parse(fs.readFileSync(file(paths, record.sessionId), "utf8"));
  assert.deepEqual(stored, record);
  // The display name defaults to the runtime label and can be overridden.
  const named = registerAgentSession(paths, "codex-desktop", "My desktop", NOW);
  assert.equal(named.name, "My desktop");
  assert.equal(named.runtime, "codex-desktop");
});

test("the bionic label writes into bionic-sessions/, every other runtime into agent-sessions/", (t) => {
  const paths = setup(t);
  const bionic = registerAgentSession(paths, "bionic", undefined, NOW);
  assert.equal(dirOf(paths, "bionic"), paths.bionicSessions);
  assert.ok(fs.existsSync(bionicFile(paths, bionic.sessionId)));
  assert.ok(!fs.existsSync(file(paths, bionic.sessionId)));
  const other = registerAgentSession(paths, "unsloth", undefined, NOW);
  assert.ok(fs.existsSync(file(paths, other.sessionId)));
  assert.ok(!fs.existsSync(bionicFile(paths, other.sessionId)));
});

test("register reuses the newest fresh record of the same runtime, and never another runtime's", (t) => {
  const paths = setup(t);
  const first = registerAgentSession(paths, "unsloth", undefined, NOW);
  const again = registerAgentSession(paths, "unsloth", undefined, NOW + 1000);
  assert.equal(again.sessionId, first.sessionId);
  assert.equal(again.lastSeen, iso(NOW + 1000));
  const other = registerAgentSession(paths, "codex-desktop", undefined, NOW + 2000);
  assert.notEqual(other.sessionId, first.sessionId);
  // Once none is fresh, a new session starts.
  const stale = registerAgentSession(paths, "unsloth", undefined, NOW + AGENT_ACTIVE_MS + 60_000);
  assert.notEqual(stale.sessionId, first.sessionId);
});

test("register refuses labels and names that are not plain", (t) => {
  const paths = setup(t);
  assert.throws(() => registerAgentSession(paths, "", undefined, NOW));
  assert.throws(() => registerAgentSession(paths, "Unsloth", undefined, NOW));
  assert.throws(() => registerAgentSession(paths, "../evil", undefined, NOW));
  assert.throws(() => registerAgentSession(paths, "a".repeat(33), undefined, NOW));
  assert.throws(() => registerAgentSession(paths, "unsloth", "", NOW));
  assert.throws(() => registerAgentSession(paths, "unsloth", "a/b", NOW));
  assert.throws(() => registerAgentSession(paths, "unsloth", "a\u0000b", NOW));
  assert.throws(() => registerAgentSession(paths, "unsloth", "x".repeat(65), NOW));
  assert.ok(isRuntimeLabel("unsloth"));
  assert.ok(isRuntimeLabel("a-b0"));
  assert.ok(!isRuntimeLabel("Bionic"));
  assert.ok(!isRuntimeLabel("a b"));
  assert.ok(isAgentName("My desktop"));
  assert.ok(!isAgentName(""));
  assert.ok(isAgentSessionId("019a2b3c-4d5e-7f60-8123-456789abcdef"));
  assert.ok(!isAgentSessionId("../x"));
});

test("heartbeat refreshes an existing record and never creates or repairs one", (t) => {
  const paths = setup(t);
  assert.equal(heartbeatAgentSession(paths, "019a2b3c-4d5e-7f60-8123-456789abcdef", "unsloth", NOW), false);
  const record = registerAgentSession(paths, "unsloth", undefined, NOW);
  assert.equal(heartbeatAgentSession(paths, record.sessionId, "unsloth", NOW + 5000), true);
  assert.equal(readAgentSession(paths, record.sessionId, "unsloth")!.lastSeen, iso(NOW + 5000));
  // A heartbeat for the wrong runtime does not touch the record.
  assert.equal(heartbeatAgentSession(paths, record.sessionId, "codex-desktop", NOW + 9000), false);
  assert.equal(readAgentSession(paths, record.sessionId, "unsloth")!.lastSeen, iso(NOW + 5000));
});

test("deregister removes the record; a missing or bad id is a no-op", (t) => {
  const paths = setup(t);
  const record = registerAgentSession(paths, "unsloth", undefined, NOW);
  deregisterAgentSession(paths, record.sessionId, "unsloth");
  assert.ok(!fs.existsSync(file(paths, record.sessionId)));
  deregisterAgentSession(paths, record.sessionId, "unsloth");
  deregisterAgentSession(paths, "../evil", "unsloth");
  deregisterAgentSession(paths, record.sessionId, "Bad Label");
  // The Any variant removes from both directories.
  const bionic = registerAgentSession(paths, "bionic", undefined, NOW);
  deregisterAgentSessionAny(paths, bionic.sessionId);
  assert.ok(!fs.existsSync(bionicFile(paths, bionic.sessionId)));
  deregisterAgentSessionAny(paths, "not an id!");
});

test("a record is fresh within the active window, strictly per runtime, and Any scans both directories", (t) => {
  const paths = setup(t);
  const record = registerAgentSession(paths, "unsloth", undefined, NOW);
  assert.equal(isAgentSessionFresh(paths, record.sessionId, "unsloth", NOW), true);
  assert.equal(isAgentSessionFresh(paths, record.sessionId, "unsloth", NOW + AGENT_ACTIVE_MS), true);
  assert.equal(isAgentSessionFresh(paths, record.sessionId, "unsloth", NOW + AGENT_ACTIVE_MS + 5_001), false);
  assert.equal(isAgentSessionFresh(paths, record.sessionId, "codex-desktop", NOW), false);
  assert.equal(isAgentSessionFresh(paths, "../evil", "unsloth", NOW), false);
  assert.equal(isAgentSessionFreshAny(paths, record.sessionId, NOW), true);
  assert.equal(isAgentSessionFreshAny(paths, record.sessionId, NOW + AGENT_ACTIVE_MS + 5_001), false);
  const bionic = registerAgentSession(paths, "bionic", undefined, NOW);
  assert.equal(isAgentSessionFreshAny(paths, bionic.sessionId, NOW), true);
  assert.equal(isAgentSessionFreshAny(paths, "missing", NOW), false);
});

test("findAgentSession finds a record by id alone, in either directory, and refuses bad ids", (t) => {
  const paths = setup(t);
  const record = registerAgentSession(paths, "unsloth", undefined, NOW);
  const found = findAgentSession(paths, record.sessionId);
  assert.equal(found?.runtime, "unsloth");
  assert.equal(found?.record.sessionId, record.sessionId);
  const bionic = registerAgentSession(paths, "bionic", undefined, NOW);
  assert.equal(findAgentSession(paths, bionic.sessionId)?.runtime, "bionic");
  assert.equal(findAgentSession(paths, "missing"), null);
  assert.equal(findAgentSession(paths, "../evil"), null);
  // A record whose runtime does not match its directory is not an identity:
  // the unsloth copy in bionic-sessions/ is skipped, the real one is found.
  writeJsonAtomic(bionicFile(paths, record.sessionId), record);
  assert.equal(findAgentSession(paths, record.sessionId)?.runtime, "unsloth");
});

test("readAgentSession refuses ids and labels that cannot name a file", (t) => {
  const paths = setup(t);
  assert.equal(readAgentSession(paths, "../evil", "unsloth"), null);
  assert.equal(readAgentSession(paths, "missing", "unsloth"), null);
  assert.equal(readAgentSession(paths, "missing", "Bad Label"), null);
});

test("agentSessionStatuses lists one runtime newest first, agentStatusesAll lists every runtime", (t) => {
  const paths = setup(t);
  const old = registerAgentSession(paths, "unsloth", undefined, NOW);
  // Once the first record is no longer fresh, a second one starts.
  const newer = registerAgentSession(paths, "unsloth", undefined, NOW + AGENT_ACTIVE_MS + 60_000);
  assert.notEqual(newer.sessionId, old.sessionId);
  registerAgentSession(paths, "codex-desktop", undefined, NOW + 2000);
  registerAgentSession(paths, "bionic", undefined, NOW + 3000);
  const at = NOW + AGENT_ACTIVE_MS + 120_000;
  const own = agentSessionStatuses(paths, "unsloth", at);
  assert.deepEqual(own.map((s) => s.sessionId), [newer.sessionId, old.sessionId]);
  assert.deepEqual(own.map((s) => s.live), [true, false]);
  const all = agentStatusesAll(paths, at);
  assert.equal(all.length, 4);
  assert.ok(all.every((s) => typeof s.runtime === "string" && s.runtime.length > 0));
  const runtimes = new Set(all.map((s) => s.runtime));
  assert.deepEqual([...runtimes].sort(), ["bionic", "codex-desktop", "unsloth"]);
  // Newest first.
  assert.equal(all[0].sessionId, newer.sessionId);
});

test("listAgentSessions derives the kind from the runtime, listAllAgentSessions merges both directories", (t) => {
  const paths = setup(t);
  const agent = registerAgentSession(paths, "unsloth", "Unsloth session", NOW);
  const bionic = registerAgentSession(paths, "bionic", undefined, NOW);
  const listed = listAgentSessions(paths, "unsloth", NOW);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionId, agent.sessionId);
  assert.equal(listed[0].kind, "agent");
  assert.equal(listed[0].name, "Unsloth session");
  assert.equal(listed[0].runtime, "unsloth");
  const bionicListed = listAgentSessions(paths, "bionic", NOW);
  assert.equal(bionicListed.length, 1);
  assert.equal(bionicListed[0].kind, "bionic");
  const all = listAllAgentSessions(paths, NOW);
  assert.deepEqual(all.map((s) => s.sessionId).sort(), [agent.sessionId, bionic.sessionId].sort());
  assert.equal(all.find((s) => s.sessionId === agent.sessionId)?.kind, "agent");
  assert.equal(all.find((s) => s.sessionId === bionic.sessionId)?.kind, "bionic");
  // Outside the active window nothing is listed.
  assert.equal(listAllAgentSessions(paths, NOW + AGENT_ACTIVE_MS + 60_000).length, 0);
});
