import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AGENT_RETENTION_MS, agentStatusesAll, listAllAgentSessions, registerAgentSession } from "./agent-sessions.mts";
import { nodePaths, type NodePaths } from "./config.mts";

// Issue #1156 coverage: the error paths of the two "all runtimes" readers —
// a readdir failure that is not ENOENT must throw (a failed read is not an
// empty node), an unreadable record falls back to its file time, and a record
// past the retention window is removed instead of listed.
const NOW = Date.UTC(2026, 10, 1, 9);

function setup(t: test.TestContext): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-agent-sessions-cov-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return nodePaths(root);
}

const iso = (ms: number): string => new Date(ms).toISOString();
const UUID = "3f2a1c9e-7b4d-4e2a-9c1b-8d5e6f7a8b9c";

function writeRecord(file: string, lastSeenMs: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    sessionId: UUID, runtime: "unsloth", name: "cov",
    registeredAt: iso(lastSeenMs), lastSeen: iso(lastSeenMs), source: "adapter",
  }));
}

test("agentStatusesAll throws when a session directory cannot be read for a reason other than absence", (t) => {
  const paths = setup(t);
  // A regular file where the directory belongs: readdir fails with ENOTDIR.
  fs.mkdirSync(path.dirname(paths.agentSessions), { recursive: true });
  fs.writeFileSync(paths.agentSessions, "not a directory");
  assert.throws(() => agentStatusesAll(paths, NOW), (error: NodeJS.ErrnoException) => error.code === "ENOTDIR");
});

test("listAllAgentSessions throws when a session directory cannot be read for a reason other than absence", (t) => {
  const paths = setup(t);
  fs.mkdirSync(path.dirname(paths.bionicSessions), { recursive: true });
  fs.writeFileSync(paths.bionicSessions, "not a directory");
  assert.throws(() => listAllAgentSessions(paths, NOW), (error: NodeJS.ErrnoException) => error.code === "ENOTDIR");
});

test("listAllAgentSessions keeps an unreadable record and lets its file time decide", (t) => {
  const paths = setup(t);
  const file = path.join(paths.agentSessions, `${UUID}.json`);
  fs.mkdirSync(paths.agentSessions, { recursive: true });
  fs.writeFileSync(file, "{ this is not json");
  // The record cannot be parsed, so it is no session — but its fresh mtime
  // keeps it inside the retention window, so the file survives the listing.
  assert.deepEqual(listAllAgentSessions(paths, NOW), []);
  assert.ok(fs.existsSync(file), "the unreadable record must not be removed while its file time is fresh");
});

test("listAllAgentSessions removes a record older than the retention window", (t) => {
  const paths = setup(t);
  const file = path.join(paths.agentSessions, `${UUID}.json`);
  writeRecord(file, NOW - AGENT_RETENTION_MS - 60_000);
  assert.deepEqual(listAllAgentSessions(paths, NOW), []);
  assert.ok(!fs.existsSync(file), "the expired record must be deleted");
});

test("listAllAgentSessions keeps a record inside the retention window but outside the active window", (t) => {
  const paths = setup(t);
  const file = path.join(paths.agentSessions, `${UUID}.json`);
  writeRecord(file, NOW - 2 * 60 * 60_000); // two hours old: retained, not active
  assert.deepEqual(listAllAgentSessions(paths, NOW, 60 * 60_000), []);
  assert.ok(fs.existsSync(file), "a retained record must survive a narrow active window");
});

test("registerAgentSession propagates a readdir failure that is not absence", (t) => {
  if (process.platform === "win32") return; // Windows has no POSIX read bit to take away
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-agent-reg-eacc-"));
  const paths = nodePaths(root);
  registerAgentSession(paths, "unsloth", undefined, NOW); // creates the runtime directory
  const [runtimeDir] = fs.readdirSync(paths.agentSessions);
  const dir = path.join(paths.agentSessions, runtimeDir);
  t.after(() => {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Take the read bit away: ensureDir still succeeds because the directory
  // exists, but readdirSync now fails with EACCES, which must propagate --
  // a failed read is not an empty node.
  fs.chmodSync(dir, 0o300);
  assert.throws(() => registerAgentSession(paths, "unsloth", undefined, NOW),
    (error: NodeJS.ErrnoException) => error.code === "EACCES");
});
