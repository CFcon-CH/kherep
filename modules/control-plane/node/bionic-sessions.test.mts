import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BIONIC_ACTIVE_MS, BIONIC_RETENTION_MS, bionicSessionStatuses, deregisterBionicSession, heartbeatBionicSession,
  isBionicSessionFresh, isBionicSessionId, listBionicSessions, readBionicSession, registerBionicSession,
} from "./bionic-sessions.mts";
import { ensureDir, nodePaths, type NodePaths } from "./config.mts";
import { readJson, writeJsonAtomic } from "./inbox.mts";

// ADAPTER-001: the Bionic session adapter. The record in bionic-sessions/ is
// the identity proof; KHEREP_BIONIC_SESSION_ID only names it (bionic-sessions.mts).
const NOW = Date.UTC(2026, 10, 1, 9);

function setup(t: test.TestContext): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-bionic-sessions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return nodePaths(root);
}

const file = (paths: NodePaths, id: string): string => path.join(paths.bionicSessions, `${id}.json`);
const iso = (ms: number): string => new Date(ms).toISOString();

test("register creates a UUIDv4 record, and the file is the identity proof", (t) => {
  const paths = setup(t);
  const record = registerBionicSession(paths, NOW);
  assert.match(record.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(record, { sessionId: record.sessionId, runtime: "bionic", name: "bionic",
    registeredAt: iso(NOW), lastSeen: iso(NOW), source: "adapter" });
  assert.deepEqual(readJson(file(paths, record.sessionId)), record);
  if (process.platform !== "win32") assert.equal(fs.statSync(file(paths, record.sessionId)).mode & 0o777, 0o600);
});

test("register reuses the newest fresh record and refreshes it, and starts a new session once none is fresh", (t) => {
  const paths = setup(t);
  const first = registerBionicSession(paths, NOW);
  const again = registerBionicSession(paths, NOW + 60_000);
  assert.deepEqual(again, { ...first, lastSeen: iso(NOW + 60_000) });
  // A registration after the refreshed record went stale starts a new session.
  const second = registerBionicSession(paths, NOW + 60_000 + BIONIC_ACTIVE_MS + 1);
  assert.notEqual(second.sessionId, first.sessionId);
  // The newest fresh record wins, not the older stale one.
  const reused = registerBionicSession(paths, NOW + 60_000 + BIONIC_ACTIVE_MS + 61_000);
  assert.equal(reused.sessionId, second.sessionId);
  assert.deepEqual(fs.readdirSync(paths.bionicSessions).sort(),
    [`${first.sessionId}.json`, `${second.sessionId}.json`].sort());
});

test("heartbeat refreshes an existing record and never creates or repairs one", (t) => {
  const paths = setup(t);
  const record = registerBionicSession(paths, NOW);
  assert.equal(heartbeatBionicSession(paths, record.sessionId, NOW + 1000), true);
  assert.equal(readBionicSession(paths, record.sessionId)?.lastSeen, iso(NOW + 1000));
  assert.equal(heartbeatBionicSession(paths, "019a2b3c-4d5e-7f60-8123-456789abcdef", NOW), false, "missing");
  fs.writeFileSync(file(paths, "malformed"), JSON.stringify({ sessionId: "malformed", runtime: "bionic" }));
  assert.equal(heartbeatBionicSession(paths, "malformed", NOW), false, "malformed");
  assert.equal(heartbeatBionicSession(paths, "../escape", NOW), false, "bad id");
  assert.equal(heartbeatBionicSession(paths, "x".repeat(129), NOW), false, "too long");
});

test("deregister removes the record; a missing or bad id is a no-op", (t) => {
  const paths = setup(t);
  const record = registerBionicSession(paths, NOW);
  deregisterBionicSession(paths, record.sessionId);
  assert.equal(fs.existsSync(file(paths, record.sessionId)), false);
  assert.doesNotThrow(() => deregisterBionicSession(paths, record.sessionId));
  assert.doesNotThrow(() => deregisterBionicSession(paths, "../escape"));
  assert.deepEqual(fs.readdirSync(paths.bionicSessions), []);
});

test("a record is fresh within the active window, with a 5 second tolerance ahead, and only when it is a valid record", (t) => {
  const paths = setup(t);
  const record = registerBionicSession(paths, NOW);
  const id = record.sessionId;
  assert.equal(isBionicSessionFresh(paths, id, NOW), true);
  assert.equal(isBionicSessionFresh(paths, id, NOW + BIONIC_ACTIVE_MS), true, "the edge stays fresh");
  assert.equal(isBionicSessionFresh(paths, id, NOW + BIONIC_ACTIVE_MS + 1), false, "stale");
  assert.equal(isBionicSessionFresh(paths, id, NOW - 5_000), true, "5 s ahead is tolerance");
  assert.equal(isBionicSessionFresh(paths, id, NOW - 5_001), false, "6 s ahead is not");
  assert.equal(isBionicSessionFresh(paths, "019a2b3c-4d5e-7f60-8123-456789abcdef", NOW), false, "missing");
  // A record that is not a Bionic record of this id is no identity.
  fs.writeFileSync(file(paths, "forged"), JSON.stringify({ sessionId: "forged", runtime: "bionic", name: "bionic",
    registeredAt: iso(NOW), lastSeen: iso(NOW), source: "adapter" }));
  assert.equal(isBionicSessionFresh(paths, "forged", NOW), true, "a well-formed record of its own id is fresh");
  fs.writeFileSync(file(paths, "forged"), JSON.stringify({ sessionId: "other", runtime: "bionic", name: "bionic",
    registeredAt: iso(NOW), lastSeen: iso(NOW), source: "adapter" }));
  assert.equal(isBionicSessionFresh(paths, "forged", NOW), false, "a record of another id is not");
  fs.writeFileSync(file(paths, "forged"), JSON.stringify({ sessionId: "forged", runtime: "codex", name: "bionic",
    registeredAt: iso(NOW), lastSeen: iso(NOW), source: "adapter" }));
  assert.equal(isBionicSessionFresh(paths, "forged", NOW), false, "a record of another runtime is not");
  fs.writeFileSync(file(paths, "broken"), "not json");
  assert.equal(isBionicSessionFresh(paths, "broken", NOW), false, "unreadable");
});

test("lists Bionic sessions seen within the window, skips stale ones and prunes those past retention", (t) => {
  const paths = setup(t);
  assert.deepEqual(listBionicSessions(paths, NOW), [], "no directory is no sessions");
  // Direct record files so each lastSeen is exact: register reuses fresh records.
  ensureDir(paths.bionicSessions);
  const write = (id: string, seenMs: number): void => writeJsonAtomic(file(paths, id),
    { sessionId: id, runtime: "bionic", name: "bionic", registeredAt: iso(seenMs), lastSeen: iso(seenMs), source: "adapter" });
  write("fresh", NOW - BIONIC_ACTIVE_MS + 1);
  write("stale", NOW - BIONIC_ACTIVE_MS - 1); // stale, kept until retention
  write("pruned", NOW - BIONIC_RETENTION_MS - 1); // pruned
  fs.writeFileSync(file(paths, "malformed"), JSON.stringify({ sessionId: "malformed", runtime: "bionic" }));
  assert.deepEqual(listBionicSessions(paths, NOW), [
    { sessionId: "fresh", runtime: "bionic", state: "reachable-probable", name: "bionic", kind: "bionic" },
  ]);
  assert.equal(fs.existsSync(file(paths, "pruned")), false, "past retention is pruned");
  assert.equal(fs.existsSync(file(paths, "stale")), true, "stale is kept until retention");
  assert.equal(fs.existsSync(file(paths, "malformed")), true, "malformed is skipped, not pruned");
  // A record a few seconds ahead of the clock is listed, but its state is unknown.
  write("ahead", NOW + 4_000);
  assert.deepEqual(listBionicSessions(paths, NOW).map(s => [s.sessionId, s.state]),
    [["ahead", "unknown"], ["fresh", "reachable-probable"]]);
  // A wider window lists the stale one too.
  assert.equal(listBionicSessions(paths, NOW, 2 * BIONIC_ACTIVE_MS).length, 3);
});

test("bionicSessionStatuses lists every registered session, newest first, with its liveness", (t) => {
  const paths = setup(t);
  assert.deepEqual(bionicSessionStatuses(paths, NOW), [], "no directory is no sessions");
  const fresh = registerBionicSession(paths, NOW);
  const stale = registerBionicSession(paths, NOW - BIONIC_ACTIVE_MS - 1);
  fs.writeFileSync(file(paths, "malformed"), JSON.stringify({ sessionId: "malformed", runtime: "bionic" }));
  assert.deepEqual(bionicSessionStatuses(paths, NOW), [
    { sessionId: fresh.sessionId, lastSeen: iso(NOW), live: true },
    { sessionId: stale.sessionId, lastSeen: iso(NOW - BIONIC_ACTIVE_MS - 1), live: false },
  ]);
  assert.deepEqual(bionicSessionStatuses(paths, NOW + BIONIC_ACTIVE_MS + 1),
    [{ sessionId: fresh.sessionId, lastSeen: iso(NOW), live: false },
     { sessionId: stale.sessionId, lastSeen: iso(NOW - BIONIC_ACTIVE_MS - 1), live: false }], "both stale later");
});

test("session ids name files, so only plain file-name characters are accepted", () => {
  for (const ok of ["b-1", "b.2", "b_3", "b9", "x".repeat(128)]) assert.equal(isBionicSessionId(ok), true, ok);
  for (const bad of ["", ".", "-x", "_x", "../escape", "a/b", ".hidden", "x".repeat(129), 7, null]) assert.equal(isBionicSessionId(bad), false, String(bad));
});

test("readBionicSession refuses ids that cannot name a file, and returns null for a missing record", (t) => {
  const paths = setup(t);
  const record = registerBionicSession(paths, NOW);
  assert.equal(readBionicSession(paths, record.sessionId)?.sessionId, record.sessionId);
  assert.equal(readBionicSession(paths, "../escape"), null, "traversal is not an id");
  assert.equal(readBionicSession(paths, "a/b"), null, "a slash is not an id");
  assert.equal(readBionicSession(paths, ""), null, "empty is not an id");
  assert.equal(readBionicSession(paths, "019a2b3c-4d5e-7f60-8123-456789abcdef"), null, "a valid id without a record is null");
});

test("register skips unreadable, null and invalid records, and still reuses the fresh one", (t) => {
  const paths = setup(t);
  ensureDir(paths.bionicSessions);
  // A directory named like a record file: readFileSync throws, the record is unreadable.
  fs.mkdirSync(file(paths, "broken"));
  // A file that parses to null, and a file that parses to a record that is not a valid one.
  fs.writeFileSync(file(paths, "null"), "null");
  fs.writeFileSync(file(paths, "malformed"), JSON.stringify({ sessionId: "malformed", runtime: "bionic" }));
  const record = registerBionicSession(paths, NOW);
  assert.match(record.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}/, "none of the junk is reusable, so a new id is created");
  // The junk is skipped, not repaired or removed.
  assert.ok(fs.existsSync(file(paths, "broken")));
  assert.ok(fs.existsSync(file(paths, "null")));
  assert.ok(fs.existsSync(file(paths, "malformed")));
  // The fresh valid record is still reused while the junk is present.
  const again = registerBionicSession(paths, NOW + 60_000);
  assert.deepEqual(again, { ...record, lastSeen: iso(NOW + 60_000) });
});

test("register does not reuse a record dated ahead of the clock, and the newest of two fresh records wins", (t) => {
  const paths = setup(t);
  ensureDir(paths.bionicSessions);
  const write = (id: string, seenMs: number): void => writeJsonAtomic(file(paths, id),
    { sessionId: id, runtime: "bionic", name: "bionic", registeredAt: iso(seenMs), lastSeen: iso(seenMs), source: "adapter" });
  // A record seen 6 s in the future is not fresh: a new session starts.
  write("future", NOW + 6_000);
  const record = registerBionicSession(paths, NOW);
  assert.notEqual(record.sessionId, "future");
  deregisterBionicSession(paths, record.sessionId);
  // Two fresh records: the most recently seen one is reused, the other is left alone.
  write("older", NOW - 30_000);
  write("newer", NOW - 10_000);
  const reused = registerBionicSession(paths, NOW);
  assert.equal(reused.sessionId, "newer");
  assert.equal(readBionicSession(paths, "newer")?.lastSeen, iso(NOW));
  assert.equal(readBionicSession(paths, "older")?.lastSeen, iso(NOW - 30_000), "the older fresh record is not touched");
});

test("a bionic-sessions path that is a file is a hard error for statuses and list, and for register", (t) => {
  const paths = setup(t);
  // readdirSync on a plain file throws ENOTDIR; that is not a missing directory, so it rethrows.
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.bionicSessions, "not a directory");
  assert.throws(() => bionicSessionStatuses(paths, NOW), /ENOTDIR/);
  assert.throws(() => listBionicSessions(paths, NOW), /ENOTDIR/);
  // register calls ensureDir first: with a file at the path, mkdirSync fails before the readdir.
  assert.throws(() => registerBionicSession(paths, NOW), /ENOTDIR|EEXIST/);
});

test("status and list skip unreadable records, and list decides their fate by the file time", (t) => {
  const paths = setup(t);
  ensureDir(paths.bionicSessions);
  // A directory named like a record file: readFileSync throws, the record is unreadable.
  fs.mkdirSync(file(paths, "broken"));
  // A regular file that does not parse: also unreadable, and its file time can be aged.
  fs.writeFileSync(file(paths, "corrupt"), "not json");
  const statuses = bionicSessionStatuses(paths, NOW);
  assert.deepEqual(statuses, [], "unreadable records are skipped, not listed");
  // In listBionicSessions the unreadable record falls back to the file time: within retention
  // it is skipped, past retention it is pruned.
  assert.deepEqual(listBionicSessions(paths, NOW), []);
  assert.ok(fs.existsSync(file(paths, "broken")), "within retention the unreadable files are kept");
  assert.ok(fs.existsSync(file(paths, "corrupt")));
  fs.utimesSync(file(paths, "corrupt"), new Date(NOW - BIONIC_RETENTION_MS - 1), new Date(NOW - BIONIC_RETENTION_MS - 1));
  assert.deepEqual(listBionicSessions(paths, NOW), []);
  assert.equal(fs.existsSync(file(paths, "corrupt")), false, "past retention the unreadable file is pruned");
  assert.ok(fs.existsSync(file(paths, "broken")), "only the aged file was pruned");
});
