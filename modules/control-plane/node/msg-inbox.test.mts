import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { readBionicSession, registerBionicSession } from "./bionic-sessions.mts";
import { recordCodexSession } from "./codex-sessions.mts";
import { nodePaths, type NodePaths } from "./config.mts";
import { writeLocalSessions } from "./exchange.mts";
import { getMessage, markClosedAttempt, markDelivered, markRefused, setDeliveryTask, storeMessage } from "./inbox.mts";
import { runMsg } from "./msg-cli.mts";
import { CLAUDE_PID, codexUnderClaude } from "./runtime-fixture.mts";

const SESSION = "019a2b3c-4d5e-7f60-8123-456789abcdef";
const ALIAS = "codex-89abcdef";
const OTHER = "019a2b3c-4d5e-7f60-8123-000089abcdef";
const PEER = "00000000-0000-4000-8000-0000000000cc";
const MESSAGE = "00000000-0000-4000-8000-0000000000e1";
const SECOND = "00000000-0000-4000-8000-0000000000e2";
const TASK = "00000000-0000-4000-8000-0000000000dd";
const TASK_SESSION = "019a1111-1111-7111-8111-111111111111";
const NOW = Date.UTC(2026, 5, 1);

function setup(t: test.TestContext): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-msg-inbox-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  recordCodexSession(paths, SESSION, "/work/example", NOW);
  writeLocalSessions(paths, []);
  return paths;
}

function forwarded(paths: NodePaths, id = MESSAGE, original = ALIAS, text = "Windows reply") {
  storeMessage(paths.inbox, { messageId: id, from: { nodeId: PEER, session: "codex-peer" },
    toSession: original, text, inReplyTo: SECOND, createdAt: new Date(NOW).toISOString() }, NOW);
  markClosedAttempt(paths.inbox, id, NOW, "task-example");
  setDeliveryTask(paths.inbox, id, { taskId: TASK, runtime: "codex", sessionId: TASK_SESSION });
}

async function run(paths: NodePaths, args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMsg(["inbox", "--from", SESSION, ...args], {
    paths, env: {}, now: () => NOW, out: line => out.push(line), err: line => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("original Codex inbox inspects a forwarded reply and its actual delivery identity", async (t) => {
  const paths = setup(t);
  forwarded(paths);
  const before = getMessage(paths.inbox, MESSAGE);
  const shown = await run(paths, []);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /Windows reply/);
  assert.ok(shown.out.includes(`in reply to: ${SECOND}`));
  assert.ok(shown.out.includes("forwarded to: session task-example"));
  assert.ok(shown.out.includes(`delivery task: ${TASK}`));
  assert.ok(shown.out.includes(`delivery session: ${TASK_SESSION}`));
  assert.deepEqual(getMessage(paths.inbox, MESSAGE), before, "inspection does not change delivery");
});

test("original Codex history retains forwarded delivered and refused replies", async (t) => {
  const paths = setup(t);
  forwarded(paths);
  forwarded(paths, SECOND);
  markDelivered(paths.inbox, MESSAGE);
  markRefused(paths.inbox, SECOND, "not confirmed by the session after 3 turns");
  assert.doesNotMatch((await run(paths, [])).out, /Windows reply/);
  const all = await run(paths, ["--all"]);
  assert.equal(all.code, 0, all.err);
  assert.ok(all.out.includes(`${MESSAGE}  delivered`));
  assert.ok(all.out.includes(`${SECOND}  refused`));
});

test("original Codex receive leaves forwarded delivery exclusively with its current target", async (t) => {
  const paths = setup(t);
  forwarded(paths);
  const before = getMessage(paths.inbox, MESSAGE);
  const received = await run(paths, ["--receive"]);
  assert.equal(received.code, 0, received.err);
  assert.equal(received.out, "no messages waiting for this continuation");
  assert.deepEqual(getMessage(paths.inbox, MESSAGE), before);
});

test("Codex inbox excludes a forwarded reply whose original address belongs to another chat", async (t) => {
  const paths = setup(t);
  forwarded(paths, MESSAGE, "another-chat", "foreign reply input");
  const shown = await run(paths, ["--all"]);
  assert.equal(shown.code, 0, shown.err);
  assert.doesNotMatch(shown.out, /foreign reply input|task-example/);
});

test("ambiguous Codex aliases do not expose handover history, while the exact original id still works", async (t) => {
  const paths = setup(t);
  recordCodexSession(paths, OTHER, "/work/other", NOW);
  forwarded(paths, MESSAGE, ALIAS, "ambiguous reply input");
  forwarded(paths, SECOND, SESSION, "exact original reply");
  const shown = await run(paths, ["--all"]);
  assert.equal(shown.code, 0, shown.err);
  assert.doesNotMatch(shown.out, /ambiguous reply input/);
  assert.match(shown.out, /exact original reply/);
});

async function runLocal(paths: NodePaths, sessionId = SESSION) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMsg(["inbox", "--all"], {
    paths, env: { KHEREP_SESSION_ID: sessionId }, now: () => NOW,
    out: line => out.push(line), err: line => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("duplicate non-Codex names exclude ambiguous history for both callers but preserve exact ids", async (t) => {
  const paths = setup(t);
  writeLocalSessions(paths, [SESSION, OTHER].map(sessionId => ({
    sessionId, name: "shared-name", runtime: "claude-code", state: "idle",
  })));
  forwarded(paths, MESSAGE, "shared-name", "ambiguous local reply");
  forwarded(paths, SECOND, SESSION, "exact local reply");
  const before = getMessage(paths.inbox, MESSAGE);
  for (const id of [SESSION, OTHER]) {
    const shown = await runLocal(paths, id);
    assert.equal(shown.code, 0, shown.err);
    assert.doesNotMatch(shown.out, /ambiguous local reply/);
    assert.equal(shown.out.includes("exact local reply"), id === SESSION);
  }
  assert.deepEqual(getMessage(paths.inbox, MESSAGE), before);
});

test("a unique non-Codex name still inspects original-address history without receiving it", async (t) => {
  const paths = setup(t);
  writeLocalSessions(paths, [{ sessionId: SESSION, name: "unique-name", runtime: "claude-code", state: "idle" }]);
  forwarded(paths, MESSAGE, "unique-name", "unique local reply");
  const before = getMessage(paths.inbox, MESSAGE);
  const shown = await runLocal(paths);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /unique local reply/);
  assert.deepEqual(getMessage(paths.inbox, MESSAGE), before);
});

test("a non-Codex name colliding with another session id is not a unique address", async (t) => {
  const paths = setup(t);
  writeLocalSessions(paths, [
    { sessionId: SESSION, name: OTHER, runtime: "claude-code", state: "idle" },
    { sessionId: OTHER, name: "other-name", runtime: "claude-code", state: "idle" },
  ]);
  forwarded(paths, MESSAGE, OTHER, "id collision reply");
  const shown = await runLocal(paths);
  assert.equal(shown.code, 0, shown.err);
  assert.doesNotMatch(shown.out, /id collision reply/);
});

test("invalid or unreadable non-Codex listings cannot establish alias ownership", async (t) => {
  const paths = setup(t);
  forwarded(paths, MESSAGE, "unverified-name", "unverified local reply");
  forwarded(paths, SECOND, SESSION, "exact local reply");
  for (const listing of ["invalid JSON", "{}", JSON.stringify({ sessions: "invalid" }), JSON.stringify({ sessions: [
    { sessionId: SESSION, name: "unverified-name" }, null,
  ] })]) {
    fs.writeFileSync(paths.sessions, listing);
    const shown = await runLocal(paths);
    assert.equal(shown.code, 0, shown.err);
    assert.doesNotMatch(shown.out, /unverified local reply/);
    assert.match(shown.out, /exact local reply/);
    assert.match(shown.err, /cannot verify local session names/);
  }
  fs.rmSync(paths.sessions);
  fs.mkdirSync(paths.sessions);
  const unreadable = await runLocal(paths);
  assert.equal(unreadable.code, 0, unreadable.err);
  assert.doesNotMatch(unreadable.out, /unverified local reply/);
  assert.match(unreadable.out, /exact local reply/);
  assert.match(unreadable.err, /cannot verify local session names/);
});

test("Codex inbox needs a verified sender: a recent hook record and no other node-set session (issue #200)", async (t) => {
  const paths = setup(t);
  forwarded(paths, MESSAGE, SESSION, "for the Codex session");
  const inbox = async (variables: NodeJS.ProcessEnv, now = NOW) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runMsg(["inbox", "--from", SESSION], { paths, env: variables, now: () => now,
      out: line => out.push(line), err: line => err.push(line) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  // Codex desktop: no session variable at all.
  const desktop = await inbox({});
  assert.equal(desktop.code, 0, desktop.err);
  assert.match(desktop.out, /for the Codex session/);
  // A Codex started from a Claude Code tool inherits that variable; the hook record still identifies it.
  const inherited = await inbox({ CLAUDE_CODE_SESSION_ID: "claude-session" });
  assert.equal(inherited.code, 0, inherited.err);
  assert.match(inherited.out, /for the Codex session/);
  for (const [variables, now] of [[{ KHEREP_SESSION_ID: "task-other" }, NOW],
    [{}, NOW + 12 * 60 * 60_000 + 1]] as const) {
    const refused = await inbox(variables, now);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /is not a verified sender/);
    assert.doesNotMatch(refused.out, /for the Codex session/);
  }
  // Without --from and without a session variable the error names both variables and the Codex way.
  const out: string[] = [];
  const err: string[] = [];
  assert.equal(await runMsg(["inbox"], { paths, env: {}, now: () => NOW, out: line => out.push(line), err: line => err.push(line) }), 1);
  assert.match(err.join("\n"), /none of CLAUDE_CODE_SESSION_ID \(Claude Code\), CODEX_THREAD_ID \(Codex\), KHEREP_SESSION_ID .* or KHEREP_AGENT_SESSION_ID \(a registered agent runtime\) is set; a Codex session may pass --from <its full session id>/);
});

test("msg inbox without --from inside a Codex thread lists that thread's messages (issue #471)", async (t) => {
  const paths = setup(t);
  for (const [id, toSession, text] of [[MESSAGE, SESSION, "for the thread"], [SECOND, "s-claude", "for the Claude session"]]) {
    storeMessage(paths.inbox, { messageId: id, from: { nodeId: PEER, session: "codex-peer" }, toSession, text, createdAt: new Date(NOW).toISOString() }, NOW);
  }
  const out: string[] = [];
  const err: string[] = [];
  const nested = { CLAUDE_CODE_SESSION_ID: "s-claude", CLAUDE_PID, CODEX_THREAD_ID: SESSION };
  assert.equal(await runMsg(["inbox"], { paths, env: nested, now: () => NOW, out: line => out.push(line), err: line => err.push(line),
    processTable: codexUnderClaude }), 0, err.join("\n"));
  assert.match(out.join("\n"), /\| for the thread/);
  assert.doesNotMatch(out.join("\n"), /for the Claude session/);
});

test("a Bionic inbox owner lists only its own messages and the poll refreshes its record (ADAPTER-001)", async (t) => {
  const paths = setup(t);
  const record = registerBionicSession(paths, NOW - 60_000);
  storeMessage(paths.inbox, { messageId: MESSAGE, from: { nodeId: PEER, session: "claude-peer" }, toSession: record.sessionId,
    text: "for the Bionic session", createdAt: new Date(NOW).toISOString() }, NOW);
  storeMessage(paths.inbox, { messageId: SECOND, from: { nodeId: PEER, session: "claude-peer" }, toSession: "someone-else",
    text: "for another session", createdAt: new Date(NOW).toISOString() }, NOW);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMsg(["inbox", "--all"], {
    paths, env: { KHEREP_BIONIC_SESSION_ID: record.sessionId }, now: () => NOW,
    out: line => out.push(line), err: line => err.push(line),
  });
  assert.equal(code, 0, err.join("\n"));
  assert.match(out.join("\n"), /for the Bionic session/);
  assert.doesNotMatch(out.join("\n"), /for another session/);
  // Heartbeat on use: the poll refreshed the record, so the session stays listed.
  assert.equal(readBionicSession(paths, record.sessionId)?.lastSeen, new Date(NOW).toISOString());
});
