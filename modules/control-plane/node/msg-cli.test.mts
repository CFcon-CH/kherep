import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { OPERATOR_NODE_ID, type DirectoryBody } from "../protocol-messages.mts";
import { AGENT_ACTIVE_MS } from "./agent-sessions.mts";
import { readBionicSession, registerBionicSession } from "./bionic-sessions.mts";
import { CODEX_ACTIVE_MS, recordCodexSession } from "./codex-sessions.mts";
import { nodePaths, writeConfig, type NodePaths } from "./config.mts";
import { getOutbox, getSent, recordSent, writeDirectory, writeLocalSessions } from "./exchange.mts";
import { getMessage, markDelivered, markOffered, storeMessage, writeJsonAtomic } from "./inbox.mts";
import { writeTask } from "./task-records.mts";
import { runMsg } from "./msg-cli.mts";
import { NESTED_RUNTIME, resolveTarget } from "./msg-resolve.mts";
import type { ProcessTable } from "./launch-mode.mts";
import { claudeUnderCodex, codexUnderClaude, NESTED_ENV, THREAD } from "./runtime-fixture.mts";

const SELF = "00000000-0000-4000-8000-0000000000aa";
const PEER = "00000000-0000-4000-8000-0000000000cc";
const TWIN = "00000000-0000-4000-8000-0000000000dd";
const INCOMING = "00000000-0000-4000-8000-0000000000e1";
const NOW = Date.UTC(2026, 5, 1);
const ENV = { CLAUDE_CODE_SESSION_ID: "s-self" };

const DIRECTORY: DirectoryBody = {
  nodes: [
    // Issue #441: node-a without intake (an older Worker), node-b not draining, node-c empty.
    { nodeId: SELF, name: "node-a", status: "online" },
    { nodeId: PEER, name: "node-b", status: "online",
      intake: { lastAcceptedAt: new Date(NOW - 25 * 60_000).toISOString(), oldestQueuedAt: new Date(NOW - 12 * 60_000).toISOString(), queued: 3 } },
    { nodeId: TWIN, name: "node-c", status: "offline", intake: { lastAcceptedAt: new Date(NOW - 3 * 60_000).toISOString(), oldestQueuedAt: null, queued: 0 } },
  ],
  sessions: [
    { nodeId: SELF, sessionId: "s-self", name: "review", state: "busy", runtime: "claude-code", cwd: "/work/a" },
    { nodeId: PEER, sessionId: "s-b1", name: "build", state: "idle", runtime: "claude-code" },
    { nodeId: PEER, sessionId: "s-b2", name: "build", state: "idle", runtime: "claude-code" },
    { nodeId: PEER, sessionId: "s-b3", name: "docs", state: "idle", runtime: "claude-code" },
  ],
  fetchedAt: new Date(NOW - 30_000).toISOString(),
};

function setup(t: test.TestContext, directory: DirectoryBody | null = DIRECTORY): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-msg-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  fs.mkdirSync(paths.dir, { recursive: true });
  writeConfig(paths.config, { version: 1, controlUrl: "https://control.example.com", nodeId: SELF, name: "node-a", publicKey: "x",
    privateKeyFile: paths.privateKey, policyFile: paths.policy, enrolledAt: new Date(0).toISOString() });
  if (directory) writeDirectory(paths, directory);
  writeLocalSessions(paths, [{ sessionId: "s-self", runtime: "claude-code", state: "busy", name: "review" }]);
  return paths;
}

async function run(paths: NodePaths, argv: string[], env: NodeJS.ProcessEnv = ENV, now = NOW, processTable?: () => ProcessTable | null) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMsg(argv, { paths, env, now: () => now, out: (l) => out.push(l), err: (l) => err.push(l), sleep: async () => {},
    processTable });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("resolves the node and the session by name or id and addresses the session by its id", () => {
  assert.deepEqual(resolveTarget(DIRECTORY, "node-b/docs"), { ok: true, value: { nodeId: PEER, session: "s-b3" } });
  assert.deepEqual(resolveTarget(DIRECTORY, `${PEER}/s-b1`), { ok: true, value: { nodeId: PEER, session: "s-b1" } });
  const ambiguous = resolveTarget(DIRECTORY, "node-b/build");
  assert.equal(ambiguous.ok, false);
  assert.match(!ambiguous.ok ? ambiguous.error : "", /ambiguous session on node-b "build"; candidates: build \(s-b1\), build \(s-b2\)/);
  const unknownNode = resolveTarget(DIRECTORY, "node-x/docs");
  assert.match(!unknownNode.ok ? unknownNode.error : "", /unknown node "node-x"; candidates: node-a .*node-b .*node-c/);
  const unknownSession = resolveTarget(DIRECTORY, "node-c/docs");
  assert.match(!unknownSession.ok ? unknownSession.error : "", /unknown session on node-c "docs"; candidates: none/);
  for (const bad of ["node-b", "/docs", "node-b/"]) assert.equal(resolveTarget(DIRECTORY, bad).ok, false);
});

test("msg sessions lists every node, marks this session and warns about a stale or missing directory", async (t) => {
  const paths = setup(t);
  const listed = await run(paths, ["sessions"]);
  assert.equal(listed.code, 0);
  assert.equal(listed.err, "");
  assert.match(listed.out, /node-a \(.*\) online \[this node\]\n    intake: .*\n  \* review  s-self  running  claude-code  \/work\/a/);
  assert.match(listed.out, /node-b .*\n    intake: .*\n    build  s-b1  idle-loaded  claude-code/);
  assert.match(listed.out, /node-c .* offline\n    intake: .*\n    no sessions reported/);
  assert.ok(fs.existsSync(paths.directoryRequest), "a refresh is requested");

  const stale = await run(paths, ["sessions"], ENV, NOW + 10 * 60_000);
  assert.equal(stale.code, 0);
  assert.match(stale.err, /warning: the session directory is 11 min old/);

  const missing = await run(setup(t, null), ["sessions"]);
  assert.equal(missing.code, 1);
  assert.equal(missing.out, "");
  assert.match(missing.err, /no session directory yet .*Is the daemon running\?/);
});

test("msg sessions shows each node's intake beside its connection, UNKNOWN when unmeasured (issue #441)", async (t) => {
  const fetched = new Date(NOW - 30_000).toISOString();
  const listed = await run(setup(t), ["sessions"]);
  assert.equal(listed.code, 0, listed.err);
  const lines = listed.out.split("\n");
  const after = (header: RegExp) => lines[lines.findIndex((l) => header.test(l)) + 1];
  assert.equal(after(/^node-a /), "    intake: UNKNOWN (the control plane did not report queue state; it may run an older Worker)");
  assert.equal(after(/^node-b /), `    intake: NOT DRAINING: 3 queued, oldest 12 min (over 5 min) as of ${fetched}; last intake 25 min ago`);
  assert.equal(after(/^node-c /), `    intake: queue empty as of ${fetched}; last intake 3 min ago`);
  assert.equal(lines.at(-1), "(NOT DRAINING: a node holds a queued message older than 5 min; messages to it wait in the control plane; "
    + "on that node run `kherep-node doctor` (queueDrain, intakeLatency) and read its daemon log for `lane` lines)");
  // No intake line carries a session id, name or cwd.
  for (const line of lines.filter((l) => l.startsWith("    intake:"))) assert.doesNotMatch(line, /s-self|s-b\d|review|build|docs|\/work/);

  // Every line is UNKNOWN when the directory is stale or dated ahead of this clock.
  const stale = await run(setup(t), ["sessions"], ENV, NOW + 10 * 60_000);
  assert.deepEqual(stale.out.split("\n").filter((l) => l.startsWith("    intake:")),
    Array(3).fill("    intake: UNKNOWN (the session directory is 11 min old)"));
  assert.doesNotMatch(stale.out, /NOT DRAINING/);
  const ahead = await run(setup(t, { ...DIRECTORY, fetchedAt: new Date(NOW + 3 * 60_000).toISOString() }), ["sessions"]);
  assert.deepEqual(ahead.out.split("\n").filter((l) => l.startsWith("    intake:")),
    Array(3).fill("    intake: UNKNOWN (the session directory is dated 3 min ahead of this clock)"));
  // A truncated directory: a node without intake is UNKNOWN for that reason.
  const truncated = await run(setup(t, { ...DIRECTORY, truncated: true }), ["sessions"]);
  assert.ok(truncated.out.includes("    intake: UNKNOWN (not reported in a truncated directory)"), truncated.out);
  // A record that contradicts itself is UNKNOWN, never an empty queue.
  const odd = await run(setup(t, { ...DIRECTORY, nodes: [{ nodeId: PEER, name: "node-b", status: "online",
    intake: { lastAcceptedAt: null, oldestQueuedAt: fetched, queued: 0 } }] }), ["sessions"]);
  assert.ok(odd.out.includes("    intake: UNKNOWN (the intake record is inconsistent)"), odd.out);
  const none = await run(setup(t, { ...DIRECTORY, nodes: [{ nodeId: PEER, name: "node-b", status: "online",
    intake: { lastAcceptedAt: null, oldestQueuedAt: null, queued: 0 } }] }), ["sessions"]);
  assert.ok(none.out.includes(`    intake: queue empty as of ${fetched}; last intake: none recorded by the control plane`), none.out);
  assert.doesNotMatch(none.out, /NOT DRAINING/);
});

test("msg status of a queued message names its target's intake (issue #441)", async (t) => {
  const fetched = new Date(NOW - 30_000).toISOString();
  const paths = setup(t);
  const queuedTo = async (target: string) => {
    const sent = (await run(paths, ["send", target, "x"])).out;
    recordSent(paths, sent, "queued", undefined, NOW);
    return sent;
  };
  const toPeer = await queuedTo("node-b/docs");
  const status = await run(paths, ["status", toPeer]);
  assert.equal(status.code, 0, status.err);
  assert.deepEqual(status.out.split("\n"), [`${toPeer} queued (updated ${new Date(NOW).toISOString()})`,
    `  target node-b (${PEER}) online; intake: NOT DRAINING: 3 queued, oldest 12 min (over 5 min) as of ${fetched}; last intake 25 min ago`, "Waiting; detailed cause unavailable."]);

  const toSelf = await queuedTo("node-a/s-self");
  assert.equal((await run(paths, ["status", toSelf])).out.split("\n")[1],
    `  target node-a (${SELF}) online; intake: UNKNOWN (the control plane did not report queue state; it may run an older Worker)`);
  writeDirectory(paths, { ...DIRECTORY, nodes: DIRECTORY.nodes.filter((n) => n.nodeId !== PEER) });
  assert.equal((await run(paths, ["status", toPeer])).out.split("\n")[1], `  target ${PEER}: intake UNKNOWN (not listed in the directory)`);
  writeDirectory(paths, { ...DIRECTORY, nodes: DIRECTORY.nodes.filter((n) => n.nodeId !== PEER), truncated: true });
  assert.equal((await run(paths, ["status", toPeer])).out.split("\n")[1], `  target ${PEER}: intake UNKNOWN (not listed in a truncated directory)`);
  fs.rmSync(paths.directory);
  const missing = await run(paths, ["status", toPeer]);
  assert.deepEqual([missing.code, missing.out.split("\n")[1]], [0, `  target ${PEER}: intake UNKNOWN (no session directory; is the daemon running?)`]);

  // Later states add nothing.
  writeDirectory(paths, DIRECTORY);
  recordSent(paths, toPeer, "accepted", undefined, NOW);
  assert.deepEqual((await run(paths, ["status", toPeer])).out.split("\n"), [`${toPeer} accepted (updated ${new Date(NOW).toISOString()})`, "Waiting; detailed cause unavailable."]);
});

test("msg sessions shows a Codex thread title next to the name, and the title is never an address (issue #88)", async (t) => {
  const codex = "019a0000-0000-7000-8000-0000d7d07717";
  const directory: DirectoryBody = { ...DIRECTORY, sessions: [...DIRECTORY.sessions,
    { nodeId: PEER, sessionId: codex, name: "codex-d7d07717", state: "active", runtime: "codex", kind: "codex", title: "Kherep \"Funktionen\" nachschlagen" }] };
  const listed = await run(setup(t, directory), ["sessions"]);
  assert.equal(listed.code, 0);
  assert.ok(listed.out.includes(`    codex-d7d07717  "Kherep \\"Funktionen\\" nachschlagen"  ${codex}  reachable-probable  codex`), listed.out);
  // Sessions without a title keep the earlier format.
  assert.match(listed.out, /\n    docs  s-b3  idle-loaded  claude-code\n/);
  assert.deepEqual(resolveTarget(directory, "node-b/codex-d7d07717"), { ok: true, value: { nodeId: PEER, session: codex } });
  const byTitle = resolveTarget(directory, "node-b/Kherep \"Funktionen\" nachschlagen");
  assert.equal(byTitle.ok, false);
  assert.match(!byTitle.ok ? byTitle.error : "", /unknown session on node-b/);
});

test("msg send writes an outbox record from this session's name and prints the message id", async (t) => {
  const paths = setup(t);
  const sent = await run(paths, ["send", "node-b/docs", "please", "review"]);
  assert.equal(sent.code, 0, sent.err);
  const record = getOutbox(paths, sent.out);
  // fromSessionId (issue #253): the session's id beside its name, kept locally for the reply grant.
  assert.deepEqual(record, { messageId: sent.out, fromSession: "review", fromSessionId: "s-self", to: { nodeId: PEER, session: "s-b3" },
    text: "please review", createdAt: new Date(NOW).toISOString(), depth: 0 });

  // Without a name in sessions.json the id is the sender; --from may name this same session by id or name.
  const sender = async (argv: string[], env?: NodeJS.ProcessEnv) => {
    const record = getOutbox(paths, (await run(paths, ["send", ...argv, "node-b/docs", "x"], env)).out);
    return [record?.fromSession, record?.fromSessionId];
  };
  assert.deepEqual(await sender([], { CLAUDE_CODE_SESSION_ID: "s-other" }), ["s-other", "s-other"]);
  assert.deepEqual(await sender(["--from", "s-self"]), ["s-self", "s-self"]);
  assert.deepEqual(await sender(["--from", "review"]), ["review", "s-self"]);
  const anonymous = await run(paths, ["send", "node-b/docs", "x"], {});
  assert.equal(anonymous.code, 1);
  assert.match(anonymous.err, /none of CLAUDE_CODE_SESSION_ID \(Claude Code\), CODEX_THREAD_ID \(Codex\), KHEREP_SESSION_ID \(the node's Codex runs\), KHEREP_BIONIC_SESSION_ID \(Bionic\) or KHEREP_AGENT_SESSION_ID \(a registered agent runtime\) is set; a Codex session may pass --from/);
  // Issue #200: --from is never taken as typed. Another name, with or without a session variable, is refused and nothing is written.
  for (const variables of [{}, ENV, { KHEREP_SESSION_ID: "s-self" }]) {
    const posed = await run(paths, ["send", "--from", "ops", "node-b/docs", "x"], variables);
    assert.equal(posed.code, 1);
    assert.match(posed.err, /--from "ops" is not a verified sender/);
    assert.equal(posed.out, "");
  }

  for (const [argv, pattern] of [
    [["send", "node-b/build", "x"], /ambiguous session/], [["send", "node-z/docs", "x"], /unknown node/], [["send", "node-b/docs"], /1 to 16384 characters/],
  ] as const) {
    const failed = await run(paths, [...argv]);
    assert.equal(failed.code, 1);
    assert.match(failed.err, pattern);
  }
  assert.equal((await run(setup(t, null), ["send", "node-b/docs", "x"])).code, 1);
});

test("msg send reaches a full session id the directory does not list on an online node, and only that (issue #107)", async (t) => {
  const paths = setup(t);
  const closed = "1f0e2c9a-6d0b-4c11-9f39-2a77c1d4e8b5";
  for (const target of [`node-b/${closed}`, `${PEER}/${closed}`]) {
    const sent = await run(paths, ["send", target, "--", "still there?"]);
    assert.equal(sent.code, 0, sent.err);
    assert.equal(sent.err, "kherep-node msg: note: session not listed on node-b; the node decides whether it can deliver");
    assert.deepEqual(getOutbox(paths, sent.out)?.to, { nodeId: PEER, session: closed });
  }
  // A listed session gets no note.
  assert.equal((await run(paths, ["send", "node-b/docs", "x"])).err, "");
  for (const [target, pattern] of [
    ["node-b/ghost", /unknown session on node-b "ghost"/], ["node-b/codex-2a77c1d4", /unknown session on node-b "codex-2a77c1d4"/],
    [`node-b/${closed.toUpperCase()}`, /unknown session on node-b/], [`node-x/${closed}`, /unknown node "node-x"/],
    [`node-c/${closed}`, /unknown session on node-c/],
  ] as const) {
    const refused = await run(paths, ["send", target, "x"]);
    assert.equal(refused.code, 1, target);
    assert.match(refused.err, pattern);
  }
  // attach and every other caller of resolveTarget keep needing a listed session.
  assert.equal(resolveTarget(DIRECTORY, `node-b/${closed}`).ok, false);
});

test("msg send rejects incomplete or invalid input before enqueuing a message", async t => {
  const paths = setup(t);
  const badReply = await run(paths, ["send", "--reply-to", "not-a-message-id", "--", "hello"]);
  assert.deepEqual(badReply, {
    code: 1, out: "", err: 'kherep-node msg: --reply-to needs a message id, got "not-a-message-id"',
  });

  const missingTarget = await run(paths, ["send"]);
  assert.deepEqual([missingTarget.code, missingTarget.out], [1, ""]);
  assert.match(missingTarget.err, /^kherep-node msg: no target\nusage:/);

  for (const value of ["Infinity", "-1"]) {
    assert.deepEqual(await run(paths, ["send", `--wait=${value}`, "node-b/docs", "hello"]), {
      code: 1, out: "", err: `kherep-node msg: --wait needs a number of seconds, got "${value}"`,
    });
  }
  assert.equal(fs.existsSync(paths.outbox), false);
});

test("msg send --wait times out when the daemon acknowledged only a queued message", async t => {
  const paths = setup(t);
  const out: string[] = [], err: string[] = [];
  let clock = NOW, queued = false;
  const code = await runMsg(["send", "--wait", "1", "node-b/docs", "ping"], {
    paths, env: ENV, now: () => clock, out: line => out.push(line), err: line => err.push(line),
    sleep: async ms => {
      clock += ms;
      if (queued) return;
      assert.ok(out[0]);
      assert.equal(getOutbox(paths, out[0])?.text, "ping");
      assert.ok(recordSent(paths, out[0], "queued", undefined, clock));
      queued = true;
    },
  });
  const [id, ...status] = out;
  assert.ok(id);
  assert.equal(code, 1);
  assert.ok(clock >= NOW + 1000);
  assert.deepEqual(status, ["no answer yet: queued"]);
  assert.deepEqual(err, []);
  assert.equal(getSent(paths, id)?.state, "queued");
  assert.equal(getOutbox(paths, id), null);
});

test("msg send --reply-to answers the sender of an inbox message and --wait reports the answer", async (t) => {
  const paths = setup(t);
  // The incoming message is itself a reply at depth 2, so the answer is at depth 3.
  storeMessage(paths.inbox, { messageId: INCOMING, from: { nodeId: PEER, session: "build" }, toSession: "review", text: "done?",
    createdAt: new Date(0).toISOString() }, NOW, 2);
  fs.rmSync(paths.directory); // a reply to the sender needs no directory
  const reply = await run(paths, ["send", "--reply-to", INCOMING, "yes"]);
  assert.equal(reply.code, 0, reply.err);
  assert.deepEqual(getOutbox(paths, reply.out), { messageId: reply.out, fromSession: "review", fromSessionId: "s-self",
    to: { nodeId: PEER, session: "build" }, text: "yes", inReplyTo: INCOMING, createdAt: new Date(NOW).toISOString(), depth: 3 });
  writeDirectory(paths, DIRECTORY);
  const redirected = await run(paths, ["send", "--reply-to", INCOMING, "--to", "node-b/docs", "cc"]);
  assert.deepEqual(getOutbox(paths, redirected.out)?.to, { nodeId: PEER, session: "s-b3" });
  assert.match((await run(paths, ["send", "--reply-to", "00000000-0000-4000-8000-0000000000ff", "x"])).err, /not in this node's inbox/);

  // --wait: the sleep hook plays the daemon and moves the record to sent/.
  const out: string[] = [];
  let calls = 0;
  const code = await runMsg(["send", "--wait", "5", "node-b/docs", "ping"], {
    paths, env: ENV, now: () => NOW, out: (l) => out.push(l), err: () => {},
    sleep: async () => { recordSent(paths, out[0], calls++ === 0 ? "queued" : "accepted"); },
  });
  assert.deepEqual([code, out[1]], [0, "accepted"]);
  let clock = NOW;
  const timeout = await runMsg(["send", "--wait", "1", "node-b/docs", "ping"], { paths, env: ENV, now: () => clock, out: (l) => out.push(l),
    err: () => {}, sleep: async (ms) => { clock += ms; } });
  assert.deepEqual([timeout, out.at(-1)], [1, "no answer yet: not sent by the daemon yet"]);
});

test("msg send refuses an implicit reply to an operator API message", async t => {
  const paths = setup(t);
  const original = storeMessage(paths.inbox, {
    messageId: INCOMING, from: { nodeId: OPERATOR_NODE_ID, session: "operator" }, toSession: "review",
    text: "Please check the report.", createdAt: new Date(NOW).toISOString(),
  }, NOW);

  assert.deepEqual(await run(paths, ["send", "--reply-to", INCOMING, "checked"]), {
    code: 1, out: "", err: "kherep-node msg: the message came from the operator API and cannot be answered with msg send",
  });
  assert.deepEqual(getMessage(paths.inbox, INCOMING), original);
  assert.equal(fs.existsSync(paths.outbox), false);
});

test("msg send --wait reports a final refusal after a queued acknowledgement", async t => {
  const paths = setup(t);
  const out: string[] = [], err: string[] = [];
  const reason = "not accepted by node policy";
  let clock = NOW, polls = 0;
  const code = await runMsg(["send", "--wait", "2", "node-b/docs", "ping"], {
    paths, env: ENV, now: () => clock, out: line => out.push(line), err: line => err.push(line),
    sleep: async ms => {
      clock += ms;
      assert.ok(out[0]);
      const state = polls++ === 0 ? "queued" : "refused";
      assert.ok(recordSent(paths, out[0], state, state === "refused" ? reason : undefined, clock));
    },
  });

  assert.equal(code, 1);
  assert.equal(polls, 2, "the queued acknowledgement is not a final answer");
  assert.deepEqual(out.slice(1), [`refused: ${reason}`]);
  assert.deepEqual(err, []);
  assert.equal(getSent(paths, out[0]!)?.state, "refused");
  assert.equal(getOutbox(paths, out[0]!), null);
});

test("msg inbox shows this session's messages, msg status the state of a sent one", async (t) => {
  const paths = setup(t);
  const deliver = (messageId: string, toSession: string) => storeMessage(paths.inbox, { messageId, from: { nodeId: PEER, session: "build" },
    toSession, text: "line one\nline two", createdAt: new Date(0).toISOString() });
  deliver(INCOMING, "review");
  deliver("00000000-0000-4000-8000-0000000000e2", "s-self");
  deliver("00000000-0000-4000-8000-0000000000e3", "someone-else");
  markDelivered(paths.inbox, "00000000-0000-4000-8000-0000000000e2");
  const open = await run(paths, ["inbox"]);
  assert.match(open.out, new RegExp(`${INCOMING}  accepted .*\n  from: node node-b \\(${PEER}\\), session build\n  \\| line one\n  \\| line two`));
  assert.doesNotMatch(open.out, /e2|e3/);
  const all = await run(paths, ["inbox", "--all"]);
  assert.match(all.out, /0000000000e2  delivered/);
  assert.doesNotMatch(all.out, /e3/);

  const sent = (await run(paths, ["send", "node-b/docs", "x"])).out;
  assert.match((await run(paths, ["status", sent])).out, /pending: no control-plane confirmation received/);
  recordSent(paths, sent, "refused", "not accepted by node policy");
  assert.match((await run(paths, ["status", sent])).out, new RegExp(`${sent} refused: not accepted by node policy`));
  const progressId = (await run(paths, ["send", "node-b/docs", "x"])).out;
  recordSent(paths, progressId, "accepted", "legacy text must stay hidden", NOW, {
    phase: "waiting", code: "wake-unconfirmed", observedAt: new Date(NOW).toISOString(),
  });
  const progress = (await run(paths, ["status", progressId])).out;
  assert.match(progress, /accepted: the automatic wake was not confirmed; start the target turn to retry delivery/);
  assert.doesNotMatch(progress, /legacy text|private|path/i);
  // Issue #417: msg status answers for a message in this node's inbox too.
  const received = getMessage(paths.inbox, INCOMING)!.receivedAt;
  const before = await run(paths, ["status", INCOMING]);
  assert.deepEqual([before.code, before.out], [0, `${INCOMING} accepted (received ${received})\nWaiting; detailed cause unavailable.`]);
  markOffered(paths.inbox, INCOMING, NOW, "prompt");
  const offered = `  offered by: prompt at ${new Date(NOW).toISOString()} (offer 1)`;
  const after = await run(paths, ["status", INCOMING]);
  assert.deepEqual([after.code, after.out], [0, `${INCOMING} offered (received ${received})\n${offered}\nWaiting; detailed cause unavailable.`]);
  assert.ok((await run(paths, ["inbox"])).out.includes(`\n${offered}\n  | line one`), "msg inbox shows the same line");
  assert.equal((await run(paths, ["status", "00000000-0000-4000-8000-0000000000f9"])).code, 1, "an unknown id still fails");
  assert.equal((await run(paths, ["frobnicate"])).code, 2);
});

test("msg send --from preserves a recorded Codex session id", async (t) => {
  const paths = setup(t);
  const codex = "019a2b3c-4d5e-7f60-8123-456789abcdef";
  recordCodexSession(paths, codex, "/work/b", NOW);
  const sent = await run(paths, ["send", "--from", codex, "node-b/docs", "--", "hello"], {});
  assert.equal(sent.code, 0, sent.err);
  assert.equal(getOutbox(paths, sent.out)?.fromSession, codex);
  writeLocalSessions(paths, [{ sessionId: codex, name: "codex-89abcdef", runtime: "codex", state: "running" }]);
  const implicit = await run(paths, ["send", "node-b/docs", "hello"], { KHEREP_SESSION_ID: codex });
  assert.equal(implicit.code, 0, implicit.err);
  assert.equal(getOutbox(paths, implicit.out)?.fromSession, codex);
  assert.deepEqual([getOutbox(paths, sent.out)?.fromSessionId, getOutbox(paths, implicit.out)?.fromSessionId], [codex, codex]);
});

test("msg send --from refuses a Codex sender that no recent hook record verifies (issue #200)", async (t) => {
  const paths = setup(t);
  const codex = "019a2b3c-4d5e-7f60-8123-456789abcdef";
  recordCodexSession(paths, codex, "/work/b", NOW);
  const refused = async (from: string, variables: NodeJS.ProcessEnv = {}, now = NOW) => {
    const sent = await run(paths, ["send", "--from", from, "node-b/docs", "hello"], variables, now);
    assert.equal(sent.code, 1, `${from} was accepted`);
    assert.match(sent.err, /is not a verified sender/);
  };
  // A short alias, an id no hook recorded, and a record older than 12 hours.
  await refused("codex-89abcdef");
  await refused("019a2b3c-0000-7000-8000-000000000000");
  await refused(codex, {}, NOW + 12 * 60 * 60_000 + 1);
  // Another node-set session cannot name it.
  await refused(codex, { KHEREP_SESSION_ID: "task-other" });
  // An inherited Claude Code variable (Codex started from a Claude Code tool) neither verifies nor vetoes the hook record.
  for (const variables of [ENV, { CLAUDE_CODE_SESSION_ID: "" }]) {
    const inherited = await run(paths, ["send", "--from", codex, "node-b/docs", "hello"], variables);
    assert.equal(inherited.code, 0, inherited.err);
    assert.equal(getOutbox(paths, inherited.out)?.fromSession, codex);
    // Never bound to the Claude Code session whose variable it inherited (issue #253).
    assert.equal(getOutbox(paths, inherited.out)?.fromSessionId, codex);
  }
  // A node-started Codex run whose task record carries that thread may name it.
  writeTask(paths, { taskId: "00000000-0000-4000-8000-0000000000f1", runtime: "codex", name: "task-00000000", cwd: "/w", permissionMode: "auto",
    state: "running", startedAt: new Date(NOW).toISOString(), deadline: new Date(NOW + 60_000).toISOString(),
    updatedAt: new Date(NOW).toISOString(), sessionId: codex });
  const taskRun = await run(paths, ["send", "--from", codex, "node-b/docs", "hello"], { KHEREP_SESSION_ID: "task-00000000" });
  assert.equal(taskRun.code, 0, taskRun.err);
  assert.equal(getOutbox(paths, taskRun.out)?.fromSession, codex);
  assert.equal(getOutbox(paths, taskRun.out)?.fromSessionId, codex, "the thread id, not the task's name");
});

// ADAPTER-001: a Bionic session is a sender only while its registry record is
// fresh; the record is the identity, the marker only names it (fail-closed).
test("msg send from a Bionic session verifies the registry record, fresh and stale (ADAPTER-001)", async (t) => {
  const paths = setup(t);
  const id = registerBionicSession(paths, NOW).sessionId;
  const sent = await run(paths, ["send", "node-b/docs", "hello"], { KHEREP_BIONIC_SESSION_ID: id });
  assert.equal(sent.code, 0, sent.err);
  // The Bionic sender resolves to its id: no local name exists for it.
  assert.deepEqual([getOutbox(paths, sent.out)?.fromSession, getOutbox(paths, sent.out)?.fromSessionId], [id, id]);
  // Heartbeat on use: the send refreshed the record.
  assert.equal(readBionicSession(paths, id)?.lastSeen, new Date(NOW).toISOString());

  // Stale: the record is no longer fresh, nothing is sent.
  const stale = await run(paths, ["send", "node-b/docs", "hello"], { KHEREP_BIONIC_SESSION_ID: id }, NOW + 12 * 60 * 60_000 + 1);
  assert.deepEqual([stale.code, stale.out], [1, ""]);
  assert.match(stale.err, /names a Bionic session that this node does not have registered, or that is no longer fresh/);

  // --from names a fresh Bionic session by its full id; stale is refused.
  const byId = await run(paths, ["send", "--from", id, "node-b/docs", "hello"], {});
  assert.equal(byId.code, 0, byId.err);
  assert.deepEqual([getOutbox(paths, byId.out)?.fromSession, getOutbox(paths, byId.out)?.fromSessionId], [id, id]);
  const byIdStale = await run(paths, ["send", "--from", id, "node-b/docs", "hello"], {}, NOW + 12 * 60 * 60_000 + 1);
  assert.equal(byIdStale.code, 1);
  assert.match(byIdStale.err, /is not a verified sender/);
});

test("msg sessions marks background tasks and the session --from names (issue #198)", async (t) => {
  const codex = "019a2b3c-4d5e-7f60-8123-456789abcdef";
  const paths = setup(t, { ...DIRECTORY, sessions: [...DIRECTORY.sessions,
    { nodeId: SELF, sessionId: codex, name: "codex-89abcdef", state: "idle", runtime: "codex", kind: "codex" },
    { nodeId: PEER, sessionId: "019a0000-0000-7000-8000-000000000002", name: "task-3f2a1b0c", label: "intercom: codex@node-a",
      state: "running", runtime: "codex", kind: "codex-task" },
    { nodeId: PEER, sessionId: "019a0000-0000-7000-8000-000000000003", name: "task-4e5f6a7b", state: "idle", runtime: "codex",
      kind: "codex-intercom" },
    { nodeId: PEER, sessionId: "s-b4", name: "notes", state: "idle", runtime: "claude-code", kind: "interactive" }] });
  recordCodexSession(paths, codex, "/work/b", NOW);
  const listed = await run(paths, ["sessions", "--from", codex], {});
  assert.equal(listed.code, 0, listed.err);
  const lines = listed.out.split("\n");
  assert.ok(lines.includes(`  * codex-89abcdef  ${codex}  idle-loaded  codex`), listed.out);
  assert.ok(lines.includes("    intercom: codex@node-a  019a0000-0000-7000-8000-000000000002  running  codex  [background task]"), listed.out);
  // An unlabelled intercom run is still marked by its kind.
  assert.ok(lines.includes("    task-4e5f6a7b  019a0000-0000-7000-8000-000000000003  unknown  codex  [background task]"), listed.out);
  assert.ok(lines.includes("    notes  s-b4  idle-loaded  claude-code"), listed.out);
  assert.ok(lines.includes("    review  s-self  running  claude-code  /work/a"), listed.out);
  assert.match(listed.out, /\[background task\] runs as a Control Plane task, not as a desktop app chat, and the desktop apps may not list it/);
  assert.match(listed.out, /kherep-node attach <node>\/<session id>.*kherep-node task status <taskId>/);
  const unverified = await run(paths, ["sessions", "--from", "codex-89abcdef"], {});
  assert.equal(unverified.code, 1);
  assert.match(unverified.err, /not a verified sender/);
  const anonymous = await run(paths, ["sessions"], {});
  assert.match(anonymous.out, /none of CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID, KHEREP_SESSION_ID, KHEREP_BIONIC_SESSION_ID or KHEREP_AGENT_SESSION_ID names this session and no --from was given, so none is marked/);});

test("msg sessions shows the last recorded hook event of this node's Codex sessions (issue #408)", async (t) => {
  const codex = "019a2b3c-4d5e-7f60-8123-456789abcdef";
  const remote = "019a0000-0000-7000-8000-000000000004";
  const paths = setup(t, { ...DIRECTORY, sessions: [...DIRECTORY.sessions,
    { nodeId: SELF, sessionId: codex, name: "codex-89abcdef", state: "active", runtime: "codex", kind: "codex", cwd: "/work/b" },
    { nodeId: PEER, sessionId: remote, name: "codex-00000004", state: "active", runtime: "codex", kind: "codex" }] });
  recordCodexSession(paths, codex, "/work/b", NOW - 120_000, "default", "Stop");
  recordCodexSession(paths, remote, "/work/c", NOW, "default", "Stop");
  const lines = (await run(paths, ["sessions"])).out.split("\n");
  const stoppedAt = new Date(NOW - 120_000).toISOString();
  assert.ok(lines.includes(`    codex-89abcdef  ${codex}  reachable-probable  codex  /work/b  last event Stop at ${stoppedAt}`), lines.join("\n"));
  assert.ok(lines.includes(`    codex-00000004  ${remote}  reachable-probable  codex`), "another node's session shows no local record");
});

test("msg status shows the threaded replies that reached this node (issue #200)", async (t) => {
  const paths = setup(t);
  const sent = await run(paths, ["send", "node-b/docs", "question"]);
  assert.equal(sent.code, 0, sent.err);
  recordSent(paths, sent.out, "replied", undefined, NOW + 1);
  const reply = "00000000-0000-4000-8000-0000000000e2";
  const deliver = (messageId: string, nodeId: string, toSession: string, inReplyTo: string = sent.out) => storeMessage(paths.inbox,
    { messageId, from: { nodeId, session: "s-b3" }, toSession, text: "answer", inReplyTo, createdAt: new Date(NOW).toISOString() }, NOW + 2);
  deliver(reply, PEER, "review");
  // Not replies to this message: another node, another sender session, another original.
  deliver("00000000-0000-4000-8000-0000000000e3", TWIN, "review");
  deliver("00000000-0000-4000-8000-0000000000e4", PEER, "s-other");
  deliver("00000000-0000-4000-8000-0000000000e5", PEER, "review", INCOMING);
  const status = await run(paths, ["status", sent.out]);
  assert.equal(status.code, 0, status.err);
  assert.deepEqual(status.out.split("\n"), [
    `${sent.out} replied (updated ${new Date(NOW + 1).toISOString()})`,
    `  reply ${reply} from node node-b (${PEER}), session s-b3 (accepted, received ${new Date(NOW + 2).toISOString()})`,
  ]);
  // The reply keeps the original id, and the sender's inbox shows its text.
  const inbox = await run(paths, ["inbox"]);
  assert.match(inbox.out, new RegExp(`${reply}  accepted .*\\n  from: node node-b \\(${PEER}\\), session s-b3\\n  in reply to: ${sent.out}\\n  \\| answer`));
  // Issue #417: an offered reply names the path that offered it.
  markOffered(paths.inbox, reply, NOW + 3, "wake");
  assert.deepEqual((await run(paths, ["status", sent.out])).out.split("\n").slice(1), [
    `  reply ${reply} from node node-b (${PEER}), session s-b3 (offered, received ${new Date(NOW + 2).toISOString()})`,
    `    offered by: wake at ${new Date(NOW + 3).toISOString()} (offer 1)`,
  ]);
});

test("msg status names an unusable closed-session cwd, not the target policy (issue #396)", async (t) => {
  const paths = setup(t);
  const sent = (await run(paths, ["send", "node-b/docs", "x"])).out;
  const observed = new Date(NOW).toISOString();
  recordSent(paths, sent, "accepted", undefined, NOW, { phase: "waiting", code: "cwd-refused", observedAt: observed });
  const status = await run(paths, ["status", sent]);
  assert.deepEqual([status.code, status.out], [0, `${sent} accepted: the last closed-session delivery attempt was refused: the closed `
    + "session's working directory is not usable on the target node (not absolute, missing, or outside its workspace roots); the message "
    + `stays queued and is tried again each round [waiting/cwd-refused; observed ${observed}] (updated ${observed})`]);
});

// Issue #471: a Codex process started from a Claude Code tool inherits CLAUDE_CODE_SESSION_ID.
test("msg send from a codex exec started inside a Claude Code tool is sent by the Codex thread, also for --reply-to (issue #471)", async (t) => {
  const paths = setup(t);
  // An exec thread has no hook record (codex-sessions/), so nothing is recorded here.
  const sent = await run(paths, ["send", "node-b/docs", "hello"], NESTED_ENV, NOW, codexUnderClaude);
  assert.equal(sent.code, 0, sent.err);
  assert.deepEqual([getOutbox(paths, sent.out)?.fromSession, getOutbox(paths, sent.out)?.fromSessionId], [THREAD, THREAD]);
  storeMessage(paths.inbox, { messageId: INCOMING, from: { nodeId: PEER, session: "build" }, toSession: THREAD, text: "done?",
    createdAt: new Date(0).toISOString() }, NOW);
  const reply = await run(paths, ["send", "--reply-to", INCOMING, "yes"], NESTED_ENV, NOW, codexUnderClaude);
  assert.equal(reply.code, 0, reply.err);
  assert.deepEqual([getOutbox(paths, reply.out)?.fromSession, getOutbox(paths, reply.out)?.fromSessionId], [THREAD, THREAD]);
  const listed = await run(paths, ["sessions"], NESTED_ENV, NOW, codexUnderClaude);
  assert.equal(listed.code, 0, listed.err);
  assert.ok(listed.out.includes("    review  s-self  running  claude-code  /work/a"), listed.out);
});

test("msg send refuses an undecidable nesting with the fixed reason and writes nothing (issue #471)", async (t) => {
  const paths = setup(t);
  const refused = await run(paths, ["send", "node-b/docs", "hello"], NESTED_ENV, NOW, () => null);
  assert.deepEqual([refused.code, refused.out, refused.err], [1, "", `kherep-node msg: ${NESTED_RUNTIME}`]);
  assert.deepEqual(fs.existsSync(paths.outbox) ? fs.readdirSync(paths.outbox) : [], []);
  // Issue #489: the hint names the conditional hook-record requirement and no assumed cause.
  assert.match(NESTED_RUNTIME, /--from requires the full id of a Codex session a Kherep hook recorded within 12 hours; if KHEREP_SESSION_ID is set/);
  assert.doesNotMatch(NESTED_RUNTIME, /sandbox/i);
});

test("a claude -p started inside a Codex tool sends as its own Claude session (issue #471)", async (t) => {
  const paths = setup(t);
  const sent = await run(paths, ["send", "node-b/docs", "hello"], NESTED_ENV, NOW, claudeUnderCodex);
  assert.equal(sent.code, 0, sent.err);
  assert.deepEqual([getOutbox(paths, sent.out)?.fromSession, getOutbox(paths, sent.out)?.fromSessionId], ["review", "s-self"]);
});

test("msg send --from <own thread> inside that thread needs no hook record; --from <other recorded thread> still needs one (issue #471)", async (t) => {
  const paths = setup(t);
  const other = "019a2b3c-4d5e-7f60-8123-000000000099";
  const thread = { CODEX_THREAD_ID: THREAD };
  const own = await run(paths, ["send", "--from", THREAD, "node-b/docs", "hello"], thread);
  assert.equal(own.code, 0, own.err);
  assert.deepEqual([getOutbox(paths, own.out)?.fromSession, getOutbox(paths, own.out)?.fromSessionId], [THREAD, THREAD]);
  const implicit = await run(paths, ["send", "node-b/docs", "hello"], thread);
  assert.equal(getOutbox(paths, implicit.out)?.fromSession, THREAD);
  const unrecorded = await run(paths, ["send", "--from", other, "node-b/docs", "hello"], thread);
  assert.equal(unrecorded.code, 1);
  assert.match(unrecorded.err, /is not a verified sender/);
  recordCodexSession(paths, other, "/work/b", NOW);
  const recorded = await run(paths, ["send", "--from", other, "node-b/docs", "hello"], thread);
  assert.equal(recorded.code, 0, recorded.err);
  assert.equal(getOutbox(paths, recorded.out)?.fromSession, other);
});

// Issue #489: with an undecidable nesting, --from is accepted only for a fresh hook record and a matching task binding.
test("msg send --from under an undecidable nesting needs a fresh hook record and a matching task (issue #489)", async (t) => {
  const other = "019a2b3c-4d5e-7f60-8123-000000000099";
  const task = (paths: NodePaths, sessionId: string) => writeTask(paths, { taskId: "00000000-0000-4000-8000-0000000000f2", runtime: "codex",
    name: "task-00000002", cwd: "/w", permissionMode: "auto", state: "running", startedAt: new Date(NOW).toISOString(),
    deadline: new Date(NOW + 60_000).toISOString(), updatedAt: new Date(NOW).toISOString(), sessionId });
  const cases: [string, string, number | null, NodeJS.ProcessEnv, ((paths: NodePaths) => void) | null, boolean][] = [
    ["own thread, no hook record", THREAD, null, NESTED_ENV, null, false],
    ["own thread, fresh record", THREAD, NOW, NESTED_ENV, null, true],
    ["own thread, stale record", THREAD, NOW - CODEX_ACTIVE_MS - 1, NESTED_ENV, null, false],
    ["own thread, fresh record, task bound to another thread", THREAD, NOW, { ...NESTED_ENV, KHEREP_SESSION_ID: "task-00000002" },
      (paths) => task(paths, other), false],
    ["another fresh recorded thread", other, NOW, NESTED_ENV, null, true],
  ];
  for (const [label, from, seen, env, prepare, accepted] of cases) {
    const paths = setup(t);
    if (seen !== null) recordCodexSession(paths, from, "/work/b", seen);
    prepare?.(paths);
    const outbox = () => (fs.existsSync(paths.outbox) ? fs.readdirSync(paths.outbox).sort() : []);
    const before = outbox();
    const sent = await run(paths, ["send", "--from", from, "node-b/docs", "hello"], env, NOW, () => null);
    if (accepted) {
      assert.equal(sent.code, 0, `${label}: ${sent.err}`);
      assert.equal(outbox().length, before.length + 1, label);
      assert.deepEqual([getOutbox(paths, sent.out)?.fromSession, getOutbox(paths, sent.out)?.fromSessionId], [from, from], label);
    } else {
      assert.deepEqual([sent.code, sent.out], [1, ""], label);
      assert.match(sent.err, /is not a verified sender: .*a Codex session a Kherep hook recorded within 12 hours/, label);
      assert.deepEqual(outbox(), before, label);
    }
  }
});

test("msg bionic register, heartbeat, status and deregister manage the record (ADAPTER-001)", async (t) => {
  const paths = setup(t);
  const registered = await run(paths, ["bionic", "register"], {});
  assert.equal(registered.code, 0, registered.err);
  const [first, second] = registered.out.split("\n");
  const record = JSON.parse(first);
  assert.equal(record.name, "bionic");
  assert.match(record.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual([record.registeredAt, record.lastSeen], [new Date(NOW).toISOString(), new Date(NOW).toISOString()]);
  assert.equal(second, `set KHEREP_BIONIC_SESSION_ID=${record.sessionId} inline on every kherep-node command of this session, never exported`);
  const id = record.sessionId;

  // A repeated registration reuses the fresh record: the address stays stable.
  const again = JSON.parse((await run(paths, ["bionic", "register"], {})).out.split("\n")[0]);
  assert.deepEqual([again.sessionId, again.registeredAt, again.lastSeen], [id, record.registeredAt, new Date(NOW).toISOString()]);

  // heartbeat and deregister need an id.
  const noId = await run(paths, ["bionic", "heartbeat"], {});
  assert.equal(noId.code, 1);
  assert.match(noId.err, /heartbeat needs --id <session id> or KHEREP_BIONIC_SESSION_ID set/);
  const beat = await run(paths, ["bionic", "heartbeat", "--id", id], {});
  assert.deepEqual([beat.code, beat.out], [0, `ok: ${id}`]);
  const unknownBeat = await run(paths, ["bionic", "heartbeat", "--id", "00000000-0000-4000-8000-0000000000f9"], {});
  assert.equal(unknownBeat.code, 1);
  assert.match(unknownBeat.err, /no registered Bionic session/);

  // The marker names the session; --id wins over the marker.
  const beatByMarker = await run(paths, ["bionic", "heartbeat"], { KHEREP_BIONIC_SESSION_ID: id });
  assert.deepEqual([beatByMarker.code, beatByMarker.out], [0, `ok: ${id}`]);
  const beatIdOverMarker = await run(paths, ["bionic", "heartbeat", "--id", id], { KHEREP_BIONIC_SESSION_ID: "00000000-0000-4000-8000-0000000000f9" });
  assert.deepEqual([beatIdOverMarker.code, beatIdOverMarker.out], [0, `ok: ${id}`], "--id wins over the marker");
  // A marker that is not a session id names nothing: --id is still required.
  const badMarker = await run(paths, ["bionic", "heartbeat"], { KHEREP_BIONIC_SESSION_ID: "../escape" });
  assert.equal(badMarker.code, 1);
  assert.match(badMarker.err, /heartbeat needs --id <session id> or KHEREP_BIONIC_SESSION_ID set/);

  // status lists live and stale records, newest first.
  const staleId = "00000000-0000-4000-8000-0000000000f8";
  fs.mkdirSync(paths.bionicSessions, { recursive: true });
  writeJsonAtomic(path.join(paths.bionicSessions, `${staleId}.json`),
    { sessionId: staleId, runtime: "bionic", name: "bionic", registeredAt: new Date(NOW - 2 * 24 * 3600_000).toISOString(),
      lastSeen: new Date(NOW - 13 * 3600_000).toISOString(), source: "adapter" });
  const status = await run(paths, ["bionic", "status"], {});
  assert.equal(status.code, 0, status.err);
  assert.deepEqual(status.out.split("\n"),
    [`live  ${id}  seen ${new Date(NOW).toISOString()}`, `stale  ${staleId}  seen ${new Date(NOW - 13 * 3600_000).toISOString()}`]);

  // status --id shows one record with its liveness; an unknown id fails.
  const one = JSON.parse((await run(paths, ["bionic", "status", "--id", id], {})).out);
  assert.deepEqual(one, { sessionId: id, runtime: "bionic", name: "bionic", registeredAt: record.registeredAt,
    lastSeen: new Date(NOW).toISOString(), source: "adapter", live: true });
  const missing = await run(paths, ["bionic", "status", "--id", "00000000-0000-4000-8000-0000000000f9"], {});
  assert.equal(missing.code, 1);
  assert.match(missing.err, /no registered Bionic session/);

  // deregister removes the record; a missing file is a no-op.
  const gone = await run(paths, ["bionic", "deregister", "--id", id], {});
  assert.deepEqual([gone.code, gone.out], [0, `ok: ${id} deregistered`]);
  assert.equal(readBionicSession(paths, id), null);
  assert.equal((await run(paths, ["bionic", "deregister", "--id", id], {})).code, 0);

  // deregister without an id and without a marker fails; the marker alone is enough.
  const noDereg = await run(paths, ["bionic", "deregister"], {});
  assert.equal(noDereg.code, 1);
  assert.match(noDereg.err, /deregister needs --id <session id> or KHEREP_BIONIC_SESSION_ID set/);
  const rebeat = await run(paths, ["bionic", "heartbeat", "--id", id], {});
  assert.equal(rebeat.code, 1, "the record is gone, the heartbeat fails");
  const registeredAgain = JSON.parse((await run(paths, ["bionic", "register"], {})).out.split("\n")[0]);
  const byMarker = await run(paths, ["bionic", "deregister"], { KHEREP_BIONIC_SESSION_ID: registeredAgain.sessionId });
  assert.deepEqual([byMarker.code, byMarker.out], [0, `ok: ${registeredAgain.sessionId} deregistered`]);

  // No subcommand, or a further argument, is refused.
  assert.equal((await run(paths, ["bionic"], {})).code, 2);
  assert.equal((await run(paths, ["bionic", "frobnicate"], {})).code, 2);
  const extra = await run(paths, ["bionic", "register", "more"], {});
  assert.equal(extra.code, 1);
  assert.match(extra.err, /takes no further arguments/);
});

// Issue #1156: the generic runtime adapter. The record is the identity, the
// marker only names it (fail-closed), and the runtime label comes from the record.
test("msg agent register, heartbeat, status and deregister manage the record (issue #1156)", async (t) => {
  const paths = setup(t);
  const registered = await run(paths, ["agent", "register", "--runtime", "unsloth"], {});
  assert.equal(registered.code, 0, registered.err);
  const [first, second] = registered.out.split("\n");
  const record = JSON.parse(first);
  assert.equal(record.runtime, "unsloth");
  assert.equal(record.name, "unsloth");
  assert.match(record.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual([record.registeredAt, record.lastSeen], [new Date(NOW).toISOString(), new Date(NOW).toISOString()]);
  assert.equal(second, `set KHEREP_AGENT_SESSION_ID=${record.sessionId} inline on every kherep-node command of this session, never exported`);
  const id = record.sessionId;

  // register needs a plain runtime label; reusing a fresh record keeps its name.
  const noRuntime = await run(paths, ["agent", "register"], {});
  assert.equal(noRuntime.code, 1);
  assert.match(noRuntime.err, /register needs --runtime <label>/);
  const badRuntime = await run(paths, ["agent", "register", "--runtime", "Un_Sloth"], {});
  assert.equal(badRuntime.code, 1);
  assert.match(badRuntime.err, /is not a plain runtime label/);
  const named = JSON.parse((await run(paths, ["agent", "register", "--runtime", "unsloth", "--name", "My session"], {})).out.split("\n")[0]);
  assert.equal(named.sessionId, id, "the fresh record is reused");
  assert.equal(named.name, "unsloth", "reuse keeps the first record's name");

  // heartbeat needs an id; the marker names it, --id wins over the marker.
  const noId = await run(paths, ["agent", "heartbeat"], {});
  assert.equal(noId.code, 1);
  assert.match(noId.err, /heartbeat needs --id <session id> or KHEREP_AGENT_SESSION_ID set/);
  const beat = await run(paths, ["agent", "heartbeat", "--id", id], {});
  assert.deepEqual([beat.code, beat.out], [0, `ok: ${id}`]);
  const beatByMarker = await run(paths, ["agent", "heartbeat"], { KHEREP_AGENT_SESSION_ID: id });
  assert.deepEqual([beatByMarker.code, beatByMarker.out], [0, `ok: ${id}`]);
  const beatIdOverMarker = await run(paths, ["agent", "heartbeat", "--id", id], { KHEREP_AGENT_SESSION_ID: "00000000-0000-4000-8000-0000000000f9" });
  assert.deepEqual([beatIdOverMarker.code, beatIdOverMarker.out], [0, `ok: ${id}`], "--id wins over the marker");
  const unknownBeat = await run(paths, ["agent", "heartbeat", "--id", "00000000-0000-4000-8000-0000000000f9"], {});
  assert.equal(unknownBeat.code, 1);
  assert.match(unknownBeat.err, /no registered session/);

  // status --id shows the record with its liveness; --runtime lists one runtime;
  // without either, every runtime is listed with its label.
  const one = JSON.parse((await run(paths, ["agent", "status", "--id", id], {})).out);
  assert.deepEqual(one, { sessionId: id, runtime: "unsloth", name: "unsloth", registeredAt: record.registeredAt,
    lastSeen: new Date(NOW).toISOString(), source: "adapter", live: true });
  const listed = await run(paths, ["agent", "status", "--runtime", "unsloth"], {});
  assert.deepEqual(listed.out.split("\n"), [`live  ${id}  seen ${new Date(NOW).toISOString()}`]);
  const all = await run(paths, ["agent", "status"], {});
  assert.deepEqual(all.out.split("\n"), [`live  unsloth  ${id}  seen ${new Date(NOW).toISOString()}`]);

  for (const [args, message] of [
    [["register", "--runtime", "fixture-agent", "--name", "not/a/name"], /--name "not\/a\/name" is not a plain display name/],
    [["status", "--runtime", "Un_Sloth"], /--runtime "Un_Sloth" is not a plain runtime label/],
    [["deregister"], /deregister needs --id <session id> or KHEREP_AGENT_SESSION_ID set/],
  ] as const) {
    const rejected = await run(paths, ["agent", ...args], {});
    assert.deepEqual([rejected.code, rejected.out], [1, ""]);
    assert.match(rejected.err, message);
  }

  const later = NOW + AGENT_ACTIVE_MS + 1;
  const seen = new Date(NOW).toISOString();
  assert.deepEqual(await run(paths, ["agent", "status", "--runtime", "unsloth"], {}, later), {
    code: 0, out: `stale  ${id}  seen ${seen}`, err: "",
  });
  assert.deepEqual(await run(paths, ["agent", "status"], {}, later), {
    code: 0, out: `stale  unsloth  ${id}  seen ${seen}`, err: "",
  });

  // deregister removes the record; a missing file is a no-op.
  const gone = await run(paths, ["agent", "deregister", "--id", id], {});
  assert.deepEqual([gone.code, gone.out], [0, `ok: ${id} deregistered`]);
  assert.deepEqual(await run(paths, ["agent", "status", "--id", id], {}), {
    code: 1, out: "", err: `kherep-node msg: no registered session ${id} on this node; run msg agent register --runtime <label>`,
  });
  assert.equal((await run(paths, ["agent", "deregister", "--id", id], {})).code, 0);

  // No subcommand, or a further argument, is refused.
  assert.equal((await run(paths, ["agent"], {})).code, 2);
  assert.equal((await run(paths, ["agent", "frobnicate"], {})).code, 2);
  const extra = await run(paths, ["agent", "register", "more"], {});
  assert.equal(extra.code, 1);
  assert.match(extra.err, /takes no further arguments/);
});

test("msg send from an agent session verifies the registry record, fresh and stale (issue #1156)", async (t) => {
  const paths = setup(t);
  const id = JSON.parse((await run(paths, ["agent", "register", "--runtime", "unsloth"], {}, NOW - 3600_000)).out.split("\n")[0]).sessionId;
  const sent = await run(paths, ["send", "node-b/docs", "hello"], { KHEREP_AGENT_SESSION_ID: id });
  assert.equal(sent.code, 0, sent.err);
  // The agent sender resolves to its id: no local name exists for it.
  assert.deepEqual([getOutbox(paths, sent.out)?.fromSession, getOutbox(paths, sent.out)?.fromSessionId], [id, id]);
  // Heartbeat on use: the send refreshed the record.
  const after = JSON.parse((await run(paths, ["agent", "status", "--id", id], {}, NOW + 60_000)).out);
  assert.equal(after.lastSeen, new Date(NOW).toISOString());
  assert.equal(after.live, true);

  // Stale: the record is no longer fresh, nothing is sent.
  const stale = await run(paths, ["send", "node-b/docs", "hello"], { KHEREP_AGENT_SESSION_ID: id }, NOW + 12 * 60 * 60_000 + 1);
  assert.deepEqual([stale.code, stale.out], [1, ""]);
  assert.match(stale.err, /names an agent session that this node does not have registered, or that is no longer fresh/);

  // --from names a fresh agent session by its full id; stale is refused.
  const byId = await run(paths, ["send", "--from", id, "node-b/docs", "hello"], {}, NOW + 60_000);
  assert.equal(byId.code, 0, byId.err);
  assert.deepEqual([getOutbox(paths, byId.out)?.fromSession, getOutbox(paths, byId.out)?.fromSessionId], [id, id]);
  const byIdStale = await run(paths, ["send", "--from", id, "node-b/docs", "hello"], {}, NOW + 12 * 60 * 60_000 + 1);
  assert.equal(byIdStale.code, 1);
  assert.match(byIdStale.err, /is not a verified sender/);
});
