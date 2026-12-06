import fs from "node:fs";
import { isFixedSlot, type FixedSlot } from "../protocol.mts";
import { isSlotAddressResult } from "../protocol-messages.mts";
import { readSlotExchange, writeSlotExchange, slotExchangeFile } from "./exchange.mts";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  isMessageId, isMessageText, MAX_MESSAGE_TEXT, OPERATOR_NODE_ID, type MessageAddress,
} from "../protocol-messages.mts";
import { BIONIC_ACTIVE_MS, BIONIC_SESSION_ENV, bionicSessionStatuses, deregisterBionicSession, heartbeatBionicSession, isBionicSessionId, readBionicSession, registerBionicSession } from "./bionic-sessions.mts";
import { AGENT_ACTIVE_MS, AGENT_SESSION_ENV, agentSessionStatuses, agentStatusesAll, deregisterAgentSessionAny, findAgentSession, heartbeatAgentSessionAny, isAgentSessionId, isAgentName, isRuntimeLabel, registerAgentSession } from "./agent-sessions.mts";
import type { NodePaths } from "./config.mts";
import { getOutbox, getSent, writeOutbox, type OutboxRecord } from "./exchange.mts";
import { getMessage, markAnswered } from "./inbox.mts";
import {
  CODEX_THREAD_ENV, KHEREP_SESSION_ENV, processTableOnce, resolveSendTarget, senderSession, senderSessionId, SESSION_ENV, sessionIdFromEnv, type IdentityDeps,
} from "./msg-resolve.mts";
import { exactInbox, EXACT_INBOX_FLAGS } from "./msg-inbox-exact.mts";
import { inbox } from "./msg-inbox.mts";
import { stateText, status } from "./msg-status.mts";
import { sendNew } from "./msg-new.mts";
import { directoryFor, sessions } from "./msg-sessions.mts";
import { stopTask } from "./msg-stop.mts";
import { taskForSession } from "./task-records.mts";

// attach.mts reads the directory through msg-cli.
export { directoryFor };

// kherep-node msg: the session side of messaging (issue #31, step 3a). It only
// reads and writes files in the node's config directory; the daemon does the
// network part.

export const CLI_PATH = fileURLToPath(new URL("./cli.mts", import.meta.url).href);

// The command line a session runs to reach this CLI.
export function cliCommand(): string {
  return `node "${CLI_PATH}"`;
}

// The command line a task session runs (issue #79), with this CLI by absolute
// path in single quotes, which keep it literal. On macOS and Linux the daemon's
// own node goes by absolute path too. On Windows a session may run it through
// Git Bash (Claude's Bash tool) or PowerShell (Codex), so the line must work in
// both: bare `node` (the task's PATH starts with the daemon's node directory,
// task-env.mts) and the CLI path with forward slashes. No quoting of a single
// quote works in both shells, so such a path is refused.
export function taskCliCommand(platform: NodeJS.Platform = process.platform, node: string = process.execPath, cli: string = CLI_PATH): string {
  if (platform === "win32") {
    if (cli.includes("'")) throw new Error("the kherep-node CLI path contains a single quote, which no command line can quote for both Git Bash and PowerShell");
    return `node '${cli.replaceAll("\\", "/")}'`;
  }
  const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
  return `${quote(node)} ${quote(cli)}`;
}

export const MSG_USAGE = `usage:
  kherep-node msg sessions [--from <session>]
  kherep-node msg send <node>/<session> [--from <session>] [--wait <seconds>] [--] <text...>
  kherep-node msg send <node> --new claude|codex --directive <the operator's answer, verbatim> [--cwd <dir>] [--from <session>] [--wait <seconds>] [--] <text...>
  kherep-node msg send --reply-to <messageId> [--to <node>/<session>] [--from <session>] [--wait <seconds>] [--] <text...>
  kherep-node msg inbox [--from <codex-session-id>] [--all | --receive [<messageId>] | --ack <receipt>]
  kherep-node msg inbox --message-id <incoming-UUID> --from <owner-UUID> --expect-node <sender-node-UUID> --expect-session <exact-sender-ref> --expect-target-session <exact-target-ref> --expect-reply-to <sent-root-UUID> --expect-text-sha256 <safe-text-SHA256>
  kherep-node msg status <messageId>
  kherep-node msg stop <taskId | sent messageId | owned requestId> [--expected-run-version <run version>] [--wait <seconds>]
  kherep-node msg bionic register
  kherep-node msg bionic heartbeat [--id <session id>]
  kherep-node msg bionic status [--id <session id>]
  kherep-node msg bionic deregister [--id <session id>]
  kherep-node msg agent register --runtime <label> [--name <display name>]
  kherep-node msg agent heartbeat [--id <session id>]
  kherep-node msg agent status [--runtime <label> | --id <session id>]
  kherep-node msg agent deregister [--id <session id>]
Without --from the session is named by ${SESSION_ENV} (Claude Code), ${CODEX_THREAD_ENV} (Codex), ${KHEREP_SESSION_ENV} (the node's Codex runs), ${BIONIC_SESSION_ENV} (a Bionic session registered with msg bionic register) or ${AGENT_SESSION_ENV} (a session of any runtime registered with msg agent register). --from names the resolved current session, or the full id of a Codex session recorded by a Kherep hook within 12 hours, or the full id of a Bionic or agent session registered within 12 hours. The recorded-session alternative must match any node task binding from ${KHEREP_SESSION_ENV}.`;

const FINAL_OK = ["accepted", "delivered", "replied"];
const WAIT_POLL_MS = 250;

export interface MsgContext {
  paths: NodePaths;
  env: NodeJS.ProcessEnv;
  now?: () => number;
  out?: (line: string) => void;
  err?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  processTable?: IdentityDeps["processTable"]; // tests inject one; the default lists processes once, only for a nesting
}

export type Io = Required<MsgContext>;

function fail(io: Io, message: string): number {
  io.err(`kherep-node msg: ${message}`);
  return 1;
}

export interface MsgArgs {
  positionals: string[];
  values: { from?: string; to?: string; "reply-to"?: string; wait?: string; all?: boolean; receive?: boolean; ack?: string; new?: string; cwd?: string; directive?: string; id?: string; runtime?: string; name?: string;
    "expected-run-version"?: string; "message-id"?: string; "expect-node"?: string; "expect-session"?: string;
    "expect-target-session"?: string; "expect-reply-to"?: string; "expect-text-sha256"?: string };
}

export function parseMsgArgs(argv: string[]): MsgArgs {
  const parsed = parseArgs({
    args: argv, allowPositionals: true, tokens: true,
    options: { from: { type: "string" }, to: { type: "string" }, "reply-to": { type: "string" }, wait: { type: "string" }, all: { type: "boolean" }, receive: { type: "boolean" }, ack: { type: "string" },
      new: { type: "string" }, cwd: { type: "string" }, directive: { type: "string" }, id: { type: "string" }, runtime: { type: "string" }, name: { type: "string" }, "expected-run-version": { type: "string" },
      "message-id": { type: "string" }, "expect-node": { type: "string" }, "expect-session": { type: "string" },
      "expect-target-session": { type: "string" }, "expect-reply-to": { type: "string" }, "expect-text-sha256": { type: "string" } },
  });
  if (EXACT_INBOX_FLAGS.some(key => parsed.values[key] !== undefined)) {
    const names = parsed.tokens.filter(token => token.kind === "option").map(token => token.name);
    if (new Set(names).size !== names.length) throw new Error("exact-inbox-invalid-selectors");
  }
  return parsed;
}

export function runMsg(argv: string[], context: MsgContext): Promise<number> {
  let parsed: MsgArgs;
  try { parsed = parseMsgArgs(argv); } catch (error) {
    if (!argv.some(arg => EXACT_INBOX_FLAGS.some(flag => arg === `--${flag}` || arg.startsWith(`--${flag}=`)))) throw error;
    (context.err ?? console.error)("kherep-node msg: exact-inbox-invalid-selectors");
    return Promise.resolve(1);
  }
  return runMsgArgs(parsed, context);
}

// Runs parsed arguments; the Worker tests call it directly because workerd
// has no node:util parseArgs.
export async function runMsgArgs({ positionals, values }: MsgArgs, context: MsgContext): Promise<number> {
  const io: Io = {
    paths: context.paths, env: context.env, now: context.now ?? Date.now, processTable: context.processTable ?? processTableOnce(),
    out: context.out ?? ((line) => console.log(line)), err: context.err ?? ((line) => console.error(line)),
    sleep: context.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
  const positionalSelector = positionals[0] === "inbox" && positionals.slice(1).some(arg =>
    ["from", ...EXACT_INBOX_FLAGS].some(flag => arg === `--${flag}` || arg.startsWith(`--${flag}=`)));
  if (positionalSelector || EXACT_INBOX_FLAGS.some(key => values[key] !== undefined)) return exactInbox(io, positionals, values);
  const [command, ...rest] = positionals;
  if (command === "sessions") return sessions(io, values.from);
  if (command === "bionic") return bionic(io, rest, values);
  if (command === "agent") return agent(io, rest, values);
  if (command === "send") return send(io, rest, values);
  if (command === "inbox") return inbox(io, values, rest);
  if (command === "status" && rest.length === 1) return status(io, rest[0]);
  if (command === "stop" && rest.length === 1) return stopTask(io, rest[0], values);
  io.err(MSG_USAGE);
  return 2;
}

async function send(io: Io, rest: string[], values: MsgArgs["values"]): Promise<number> {
  const replyTo = values["reply-to"];
  if (values.new !== undefined) {
    if (replyTo !== undefined || values.to !== undefined) return fail(io, "--new starts a conversation and takes neither --reply-to nor --to");
    const [node, ...words] = rest;
    if (!node) return fail(io, `no target node\n${MSG_USAGE}`);
    if (isFixedSlot(node)) return fail(io, "--new cannot target a fixed slot");
    const directory = directoryFor(io);
    return directory ? sendNew(io, directory, node, words, values) : 1;
  }
  if (values.cwd !== undefined || values.directive !== undefined) return fail(io, "--cwd and --directive go with --new");
  let to: MessageAddress | null = null;
  let target = values.to;
  let words = rest;
  // A reply is one hop deeper than the message it answers, and belongs to its task.
  let depth = 0;
  let guarded = false;
  let taskId: string | undefined;
  if (replyTo !== undefined) {
    if (!isMessageId(replyTo)) return fail(io, `--reply-to needs a message id, got "${replyTo}"`);
    const original = getMessage(io.paths.inbox, replyTo);
    if (!original) return fail(io, `message ${replyTo} is not in this node's inbox`);
    depth = (original.depth ?? 0) + 1;
    guarded = original.loop !== undefined;
    taskId = original.taskId;
    if (!target) {
      if (original.from.nodeId === OPERATOR_NODE_ID) return fail(io, "the message came from the operator API and cannot be answered with msg send");
      to = { nodeId: original.from.nodeId, session: original.from.session };
    }
  } else {
    [target, ...words] = rest;
    if (!target) return fail(io, `no target\n${MSG_USAGE}`);
  }
  if (!to && replyTo === undefined && isFixedSlot(target)) {
    to = await currentSlotAddress(io, target);
    if (!to) return 1;
  }
  if (!to) {
    const directory = directoryFor(io);
    if (!directory) return 1;
    const resolved = resolveSendTarget(directory, target as string);
    if (!resolved.ok) return fail(io, resolved.error);
    to = resolved.value;
    if (resolved.note) io.err(`kherep-node msg: note: ${resolved.note}`);
  }
  const text = words.join(" ");
  if (!isMessageText(text)) return fail(io, `message text must be 1 to ${MAX_MESSAGE_TEXT} characters`);
  const from = senderSession(io.paths, io.env, values.from, io.now(), io);
  if (!from.ok) return fail(io, from.error);
  // ADAPTER-001: an active Bionic sender refreshes its record, so a session that
  // keeps sending stays listed without a separate heartbeat. A failed refresh
  // changes nothing: the send just went out with a fresh record.
  const bionicMarker = io.env[BIONIC_SESSION_ENV];
  if (bionicMarker && isBionicSessionId(bionicMarker)) heartbeatBionicSession(io.paths, bionicMarker, io.now());
  // Issue #1156: the same refresh for a session of any registered runtime.
  const agentMarker = io.env[AGENT_SESSION_ENV];
  if (agentMarker && isAgentSessionId(agentMarker)) heartbeatAgentSessionAny(io.paths, agentMarker, io.now());
  const wait = values.wait === undefined ? 0 : Number(values.wait);
  if (!Number.isFinite(wait) || wait < 0) return fail(io, `--wait needs a number of seconds, got "${values.wait}"`);

  // A session started for a task tags its messages with that task (item 5).
  // A task the Worker does not know (issue #102) tags nothing.
  const own = taskForSession(io.paths, sessionIdFromEnv(io.paths, io.env, io));
  taskId = (own && !own.local ? own.taskId : undefined) ?? taskId;
  const record: OutboxRecord = { messageId: crypto.randomUUID(), fromSession: from.value,
    fromSessionId: senderSessionId(io.paths, io.env, from.value, io), to, text,
    ...(replyTo ? { inReplyTo: replyTo } : {}), ...(taskId ? { taskId } : {}), createdAt: new Date(io.now()).toISOString(), depth, ...(guarded ? { guarded: true as const } : {}) };
  writeOutbox(io.paths, record);
  if (replyTo) markAnswered(io.paths.inbox, replyTo);
  io.out(record.messageId);
  return wait > 0 ? waitForAnswer(io, record.messageId, wait * 1000) : 0;
}

// ADAPTER-001: the Bionic session adapter. A Bionic session registers itself
// with the node (register), refreshes its record while it is active (heartbeat,
// and every msg send with the marker set), and leaves it again (deregister).
// The record in bionic-sessions/ is the identity: msg send and msg inbox verify
// KHEREP_BIONIC_SESSION_ID against it (msg-resolve.mts).
async function bionic(io: Io, rest: string[], values: MsgArgs["values"]): Promise<number> {
  const fail = (message: string): number => { io.err("kherep-node msg: " + message); return 1; };
  const [command] = rest;
  if (rest.length > 1) return fail(`msg bionic ${command ?? ""} takes no further arguments\n${MSG_USAGE}`);
  const marker = io.env[BIONIC_SESSION_ENV];
  const id = values.id ?? (marker && isBionicSessionId(marker) ? marker : undefined);
  switch (command) {
    case "register": {
      const record = registerBionicSession(io.paths, io.now());
      io.out(JSON.stringify({ sessionId: record.sessionId, name: record.name, registeredAt: record.registeredAt, lastSeen: record.lastSeen }));
      io.out(`set ${BIONIC_SESSION_ENV}=${record.sessionId} inline on every kherep-node command of this session, never exported`);
      return 0;
    }
    case "heartbeat": {
      if (!id) return fail(`heartbeat needs --id <session id> or ${BIONIC_SESSION_ENV} set`);
      if (!heartbeatBionicSession(io.paths, id, io.now())) return fail(`no registered Bionic session ${id} on this node; run msg bionic register`);
      io.out(`ok: ${id}`);
      return 0;
    }
    case "status": {
      if (id) {
        const record = readBionicSession(io.paths, id);
        if (!record || record.sessionId !== id) return fail(`no registered Bionic session ${id} on this node; run msg bionic register`);
        const live = Date.parse(record.lastSeen) <= io.now() + 5_000 && io.now() - Date.parse(record.lastSeen) <= BIONIC_ACTIVE_MS;
        io.out(JSON.stringify({ ...record, live }));
        return 0;
      }
      for (const status of bionicSessionStatuses(io.paths, io.now())) io.out(`${status.live ? "live" : "stale"}  ${status.sessionId}  seen ${status.lastSeen}`);
      return 0;
    }
    case "deregister": {
      if (!id) return fail(`deregister needs --id <session id> or ${BIONIC_SESSION_ENV} set`);
      deregisterBionicSession(io.paths, id);
      io.out(`ok: ${id} deregistered`);
      return 0;
    }
    default:
      io.err(MSG_USAGE);
      return 2;
  }
}

// Issue #1156: the generic runtime adapter. A session of any registered agent
// runtime registers itself with the node (register --runtime <label>), refreshes
// its record while it is active (heartbeat, and every msg send with the marker
// set), and leaves it again (deregister). The record in agent-sessions/ (or
// bionic-sessions/ for the bionic label) is the identity: msg send and msg inbox
// verify KHEREP_AGENT_SESSION_ID against it (msg-resolve.mts). The runtime
// label comes from the record, never from the marker.
async function agent(io: Io, rest: string[], values: MsgArgs["values"]): Promise<number> {
  const fail = (message: string): number => { io.err("kherep-node msg: " + message); return 1; };
  const [command] = rest;
  if (rest.length > 1) return fail(`msg agent ${command ?? ""} takes no further arguments\n${MSG_USAGE}`);
  const marker = io.env[AGENT_SESSION_ENV];
  const id = values.id ?? (marker && isAgentSessionId(marker) ? marker : undefined);
  switch (command) {
    case "register": {
      const runtime = values.runtime;
      if (!runtime) return fail("register needs --runtime <label>, a plain lowercase name like unsloth");
      if (!isRuntimeLabel(runtime)) return fail(`--runtime ${JSON.stringify(runtime)} is not a plain runtime label (a-z, 0-9 and -, 1 to 32 characters)`);
      if (values.name !== undefined && !isAgentName(values.name)) return fail(`--name ${JSON.stringify(values.name)} is not a plain display name (1 to 64 characters, no path separators or control characters)`);
      const record = registerAgentSession(io.paths, runtime, values.name, io.now());
      io.out(JSON.stringify({ sessionId: record.sessionId, runtime: record.runtime, name: record.name, registeredAt: record.registeredAt, lastSeen: record.lastSeen }));
      io.out(`set ${AGENT_SESSION_ENV}=${record.sessionId} inline on every kherep-node command of this session, never exported`);
      return 0;
    }
    case "heartbeat": {
      if (!id) return fail(`heartbeat needs --id <session id> or ${AGENT_SESSION_ENV} set`);
      if (!heartbeatAgentSessionAny(io.paths, id, io.now())) return fail(`no registered session ${id} on this node; run msg agent register --runtime <label>`);
      io.out(`ok: ${id}`);
      return 0;
    }
    case "status": {
      if (values.runtime !== undefined) {
        const runtime = values.runtime;
        if (!isRuntimeLabel(runtime)) return fail(`--runtime ${JSON.stringify(runtime)} is not a plain runtime label (a-z, 0-9 and -, 1 to 32 characters)`);
        for (const status of agentSessionStatuses(io.paths, runtime, io.now())) io.out(`${status.live ? "live" : "stale"}  ${status.sessionId}  seen ${status.lastSeen}`);
        return 0;
      }
      if (id) {
        const found = findAgentSession(io.paths, id);
        if (!found || found.record.sessionId !== id) return fail(`no registered session ${id} on this node; run msg agent register --runtime <label>`);
        const live = Date.parse(found.record.lastSeen) <= io.now() + 5_000 && io.now() - Date.parse(found.record.lastSeen) <= AGENT_ACTIVE_MS;
        io.out(JSON.stringify({ ...found.record, live }));
        return 0;
      }
      for (const status of agentStatusesAll(io.paths, io.now())) io.out(`${status.live ? "live" : "stale"}  ${status.runtime}  ${status.sessionId}  seen ${status.lastSeen}`);
      return 0;
    }
    case "deregister": {
      if (!id) return fail(`deregister needs --id <session id> or ${AGENT_SESSION_ENV} set`);
      deregisterAgentSessionAny(io.paths, id);
      io.out(`ok: ${id} deregistered`);
      return 0;
    }
    default:
      io.err(MSG_USAGE);
      return 2;
  }
}

// Waits until the target node accepted or refused the message, or the Worker
// gave up on it. queued is not an answer yet.
async function waitForAnswer(io: Io, messageId: string, timeoutMs: number): Promise<number> {
  const deadline = io.now() + timeoutMs;
  for (;;) {
    const sent = getSent(io.paths, messageId);
    if (sent && sent.state !== "queued") {
      io.out(stateText(sent, io.now()));
      return FINAL_OK.includes(sent.state) ? 0 : 1;
    }
    if (io.now() >= deadline) {
      io.out(`no answer yet: ${sent ? sent.state : "not sent by the daemon yet"}`);
      return 1;
    }
    await io.sleep(WAIT_POLL_MS);
  }
}

async function currentSlotAddress(io: Io, slot: FixedSlot): Promise<MessageAddress | null> {
  const requestId = crypto.randomUUID();
  writeSlotExchange(io.paths, "address", requestId, { slot, requestId });
  const start = Date.now();
  try {
    while (Date.now() - start < 10_000) {
      const result = readSlotExchange(io.paths, "address-result", requestId);
      if (isSlotAddressResult(result) && result.requestId === requestId && result.slot === slot) {
        if ("address" in result) return result.address;
        fail(io, `slot ${slot} is unavailable`); return null;
      }
      await io.sleep(100);
    }
    fail(io, `slot ${slot} lookup unconfirmed`); return null;
  } finally {
    for (const kind of ["address", "address-result"]) fs.rmSync(slotExchangeFile(io.paths, kind, requestId), { force: true });
  }
}
