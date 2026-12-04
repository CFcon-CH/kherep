// Issue #1116 coverage: the two fail-closed catches around session reads in
// the msg path. A corrupt Codex session record must not verify a --from
// sender (the read failure is swallowed, the sender stays unverified), and a
// directory request that cannot be written must not stop the directory read
// below from reporting what is there.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { DirectoryBody } from "../protocol-messages.mts";
import { nodePaths, writeConfig, type NodePaths } from "./config.mts";
import { writeDirectory } from "./exchange.mts";
import { senderSession } from "./msg-resolve.mts";
import { directoryFor, sessions } from "./msg-sessions.mts";
import { readProcessTableSync, runtimeIdentity } from "./runtime-identity.mts";

const NOW = Date.UTC(2026, 10, 1, 9);

function setup(t: test.TestContext): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-msg-verify-edges-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return nodePaths(root);
}

test("senderSession does not verify --from against a corrupt Codex session record", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-msg-verify-edges-"));
  try {
    const paths = nodePaths(root);
    fs.mkdirSync(paths.codexSessions, { recursive: true });
    // A record that is not JSON: readCodexSession throws inside
    // recentCodexSession, the catch swallows it, and the sender stays
    // unverified instead of the read failing the command.
    const from = "019c-corrupt-record";
    fs.writeFileSync(path.join(paths.codexSessions, `${from}.json`), "{ this is not json");
    const res = senderSession(paths, {}, from, NOW);
    assert.equal(res.ok, false);
    assert.match(res.ok === false ? res.error : "", /not a verified sender/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("directoryFor reports the directory even when the refresh request cannot be written", (t) => {
  const paths = setup(t);
  // A directory where the request file belongs: requestDirectory's
  // writeFileSync fails with EISDIR, the catch swallows it, and the read
  // below still reports that there is no directory yet.
  fs.mkdirSync(paths.directoryRequest, { recursive: true });
  const errs: string[] = [];
  const dir = directoryFor({ paths, now: () => NOW, err: (line) => errs.push(line) });
  assert.equal(dir, null);
  assert.match(errs.join("\n"), /no session directory yet/);
});

const NODE = "00000000-0000-4000-8000-0000000000aa";
const CODEX_SESSION = "019a0000-0000-7000-8000-00000000c0de";

test("sessions lists a Codex session whose hook record is corrupt without an event suffix", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-msg-sessions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  fs.mkdirSync(paths.dir, { recursive: true });
  writeConfig(paths.config, { version: 1, controlUrl: "https://control.example.com", nodeId: NODE, name: "win",
    publicKey: "x", privateKeyFile: paths.privateKey, policyFile: paths.policy, enrolledAt: new Date(0).toISOString() });
  const directory: DirectoryBody = {
    nodes: [{ nodeId: NODE, name: "win", status: "online" }],
    sessions: [{ nodeId: NODE, sessionId: CODEX_SESSION, name: "codex-c0de", state: "active", runtime: "codex", kind: "codex" }],
    fetchedAt: new Date(NOW - 30_000).toISOString(),
  };
  writeDirectory(paths, directory);
  // The hook record of the session is not JSON: lastEvent's read throws and
  // the catch reports no event instead of failing the whole listing.
  fs.mkdirSync(paths.codexSessions, { recursive: true });
  fs.writeFileSync(path.join(paths.codexSessions, `${CODEX_SESSION}.json`), "{ this is not json");
  const out: string[] = [];
  const err: string[] = [];
  const io = { paths, env: {}, now: () => NOW, out: (l: string) => out.push(l), err: (l: string) => err.push(l), sleep: async () => {}, processTable: () => null };
  const code = sessions(io);
  assert.equal(code, 0);
  const line = out.find((l) => l.includes(CODEX_SESSION));
  assert.ok(line, `the session line is missing from: ${out.join(" | ")}`);
  assert.doesNotMatch(line!, /last event/);
});

test("runtimeIdentity is fail-closed when the process table read throws", () => {
  // A Claude marker and a Codex thread together ask for the ancestry walk;
  // a table read that throws must decide nothing, not crash the command.
  const env = { CLAUDE_CODE_SESSION_ID: "claude-session-1", CODEX_THREAD_ID: CODEX_SESSION, CLAUDE_PID: "4242" };
  const res = runtimeIdentity(env, { processTable: () => { throw new Error("ps is unavailable"); } });
  assert.equal(res.ok, false);
  assert.equal(res.ok === false ? res.code : "", "nested-undecided");
});

test("readProcessTableSync takes a real process listing or reports none", () => {
  // The real seam: on the CI shards this runs ps (or, for the explicit
  // win32 argument on Linux and macOS, fails to spawn and reports none).
  const table = readProcessTableSync();
  assert.ok(table === null || table instanceof Map);
  const win = readProcessTableSync("win32");
  assert.ok(win === null || win instanceof Map);
});