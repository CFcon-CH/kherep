import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, vi } from "vitest";

import { makeEnvelope, parseEnvelope, type Envelope, type SessionInfo, type MessageType } from "../../protocol.mts";
import type { McpCredentialBody, McpInboxItem, McpIntentReceiptBody, McpRuntime } from "../../protocol-mcp.mts";
import { MESSAGING_CAPABILITY, type MessageDeliverBody } from "../../protocol-messages.mts";
import { NodeClient } from "../../node/client.mts";
import { nodePaths, type NodePaths } from "../../node/config.mts";
import { exchangeOptions, recordingSessions } from "../../node/exchange.mts";
import { generateIdentity } from "../../node/identity.mts";
import { CodexActivity } from "../../node/exchange-sessions.mts";
import { readNativeMcpAssignment } from "../../node/mcp-assignment.mts";
import { attachLiveness } from "../../node/liveness-pass.mts";
import { createAdmissionAuthority } from "../../node/session-authority.mts";
import { syntheticListing } from "../../node/session-authority-fixture.mts";
import { storeMessage } from "../../node/inbox.mts";
import { DEFAULT_POLICY, type NodePolicy } from "../../node/policy.mts";
import { handleMcp } from "../src/mcp-http.mts";
import type { Env } from "../src/env.mts";
import { BASE, FACTS, authenticate, enroll, newKey, registry, workerFetch, type TestSocket } from "./helpers.mts";

// Issue #192 source-level fixture: one enrolled node with two Claude Code
// chats, wired as the daemon wires it (node/daemon.mts), so a native call runs
// the real trusted PreToolUse hook, the node intent exchange, the Registry and
// the stateless MCP HTTP handler. All identifiers are synthetic.
const WAIT = { timeout: 5_000, interval: 25 };
const enabledEnv = { ...env, REMOTE_MCP_ENABLED: "true" } as Env;
export const CHAT_A = "synthetic-chat-a";
export const CHAT_B = "synthetic-chat-b";
export const PEER_SESSION = "synthetic-peer";

// The worker typecheck resolves node/ sources against the Workers types, under
// which Buffer#toString(encoding) in the hook and credential reader does not
// compile; the root typecheck covers both modules with Node types. vitest loads
// them unchanged at runtime under nodejs_compat. These are their signatures.
interface HookModule {
  processMcpIntentHook(input: Record<string, unknown>, root: string, now: number, runtime: McpRuntime):
    Promise<HookOutput | null>;
}
export interface HookOutput {
  hookSpecificOutput: { hookEventName: "PreToolUse"; updatedInput?: Record<string, unknown>;
    permissionDecision?: "allow" | "deny"; permissionDecisionReason?: string };
}
interface LocalModule {
  hasMcpCredential(paths: NodePaths): boolean;
  recordMcpCredential(paths: NodePaths, body: McpCredentialBody): void;
  recordMcpIntentReceipt(paths: NodePaths, inflight: Set<string>, body: McpIntentReceiptBody): void;
  disableMcp(paths: NodePaths, inflight: Set<string>): void;
  readMcpInbox(paths: NodePaths, sessionId: string, limit: number, messageId?: string): McpInboxItem[];
  answerMcpInbox(paths: NodePaths, messageIds: string[]): void;
  pollMcpIntents(client: NodeClient, paths: NodePaths, inflight: Set<string>, send: (frame: string) => boolean): Promise<void>;
}
const runtimeOnly = (name: string): Promise<unknown> =>
  import(/* @vite-ignore */ new URL(`../../node/${name}.mts`, import.meta.url).href);

const POLICY: NodePolicy ={ ...DEFAULT_POLICY, remoteMcp: { enabled: true, claudeCode: true },
  messaging: { accept: [{ session: "*", from: ["*"] }] } };

export interface NativeNode {
  nodeId: string;
  root: string;
  paths: NodePaths;
  // Every frame the Worker sent to this node, in arrival order.
  received: Envelope[];
  sent: Envelope[];
  sendFrame(type: MessageType, body: Record<string, unknown>): void;
  nativeAssignment(sessionId: string): ReturnType<typeof readNativeMcpAssignment>;
  holdAssignment(): { entered(): boolean; release(): void };
  activityIdle(): boolean;
  // Every session the local MCP inbox reader was asked for.
  inboxReads: string[];
  hook(sessionId: string, toolUseId: string, tool: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  // The trusted hook's complete output for a raw native PreToolUse input.
  nativeHook(input: Record<string, unknown>, runtime?: McpRuntime): Promise<HookOutput | null>;
  // Publishes the current session listing, as periodic publication does.
  publishSessions(): Promise<void>;
  // Replaces the daemon connection: a fresh client and in-memory state over the same node files.
  restart(): Promise<void>;
  mcp(): Promise<Client>;
  close(): Promise<void>;
}

// One shared test-only shim supports multiple synthetic nodes without nesting a spy on itself.
const ownedRoots = new Set<string>();
let restoreRename: (() => void) | undefined;
function trackSyntheticRoot(root: string): () => void {
  if (ownedRoots.size === 0) {
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if ([...ownedRoots].some((r) => String(to).startsWith(r + path.sep))) fs.utimesSync(to, new Date(), new Date());
    });
    restoreRename = () => spy.mockRestore();
  }
  ownedRoots.add(root);
  return () => { ownedRoots.delete(root); if (ownedRoots.size === 0) { restoreRename?.(); restoreRename = undefined; } };
}

// `sessions` is read on every listing, so a caller may change it in place.
export async function startNativeNode(name: string, sessions: SessionInfo[], codex = false): Promise<NativeNode> {
  const { processMcpIntentHook } = await runtimeOnly("mcp-intent-hook") as HookModule;
  const { answerMcpInbox, disableMcp, hasMcpCredential, pollMcpIntents, readMcpInbox, recordMcpCredential, recordMcpIntentReceipt } =
    await runtimeOnly("mcp-local") as LocalModule;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-two-chat-"));
  // The workerd test file system reports mtimeMs 0 for every file. The intent
  // exchange reads mtime as publication time, so 0 makes a fresh intent look
  // expired and lets one hook prune another's pending file. Stamp the current
  // time on each atomic publication under this root, as a real file system does.
  const releaseRename = trackSyntheticRoot(root);
  const paths = nodePaths(root);
  fs.mkdirSync(paths.dir, { recursive: true });
  const policy: NodePolicy = codex ? { ...POLICY, remoteMcp: { enabled: true } } : POLICY;
  fs.writeFileSync(paths.policy, JSON.stringify(policy));
  const nativeHome = path.join(root, "synthetic-native");
  if (codex) {
    const dir = path.join(nativeHome, "sessions", "2026", "11", "09");fs.mkdirSync(dir, { recursive: true });
    for (const row of sessions) fs.writeFileSync(path.join(dir, `rollout-synthetic-${row.sessionId}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id: row.sessionId, originator: "Codex Desktop", source: "vscode" } }) + "\n");
    fs.writeFileSync(path.join(nativeHome, "session_index.jsonl"), sessions.map(row => JSON.stringify({ id: row.sessionId,
      thread_name: row.title, updated_at: "2026-11-09T00:00:00Z" })).join("\n") + "\n");
  }
  const identity = generateIdentity();
  const nodeId = await enroll({ publicKey: identity.publicKey, privateKey: undefined as unknown as CryptoKey }, name);
  const received: Envelope[] = [];
  const sent: Envelope[] = [];
  const facts = codex ? { ...FACTS, os: "darwin" } : FACTS;
  const inboxReads: string[] = [];
  const authority = createAdmissionAuthority(paths);
  let codexActivity = new CodexActivity();
  let assignmentGate: Promise<void> | undefined, assignmentEntered = false;
  const list = recordingSessions(paths, async () => {
    const now = Date.now();
    const rows = [...sessions];
    if (codex) return attachLiveness(rows, { status: "unknown", observedAt: now, complete: false, source: "unsupported", reasonCode: "unsupported" });
    return syntheticListing(authority, rows, rows.map(({ runtime, sessionId }) => ({ runtime, sessionId,
      holder: { status: "value", value: { present: true, creationIdentity: "synthetic-holder" }, source: "native-holder", observedAt: now, complete: true, reasonCode: "observed" },
      turn: { status: "value", value: "running", source: "native-turn", observedAt: now, complete: true, reasonCode: "observed" },
    })), now);
  }, () => {}, undefined, undefined, undefined, authority, undefined, codexActivity);
  let inflight = new Set<string>();
  let client: NodeClient;
  let ws: WebSocket;
  // One ordered lane for received frames and intent rounds, as in the daemon.
  let chain = Promise.resolve();
  const send = (frame: string): boolean => { const parsed = parseEnvelope(frame);if (parsed.ok) sent.push(parsed.envelope); ws.send(frame); return true; };
  const connect = async (): Promise<void> => {
    const current = new Set<string>();
    inflight = current;
    const connected = new NodeClient({
      nodeId, identity, policy, codexActivity,
      ...(codex ? { assignmentIdentity: async (id: string, context: Parameters<typeof readNativeMcpAssignment>[2]) => {
        const native = await readNativeMcpAssignment(nativeHome,id,context);assignmentEntered = true;await assignmentGate;return native;
      } } : {}),
      handlers: { "node.status": async () => ({}), "runtime.list": async () => [], "session.list": list },
      facts: () => facts, runtimes: async () => [{ name: codex ? "codex" : "claude-code", kind: "cli" }], sessions: list,
      storeMessage: (body) => { storeMessage(paths.inbox, body); },
      mcpCredentialPresent: () => hasMcpCredential(paths),
      mcpCredential: (body) => recordMcpCredential(paths, body),
      mcpIntentReceipt: (body) => recordMcpIntentReceipt(paths, current, body),
      mcpDisabled: () => disableMcp(paths, current),
      readMcpInbox: (sessionId, limit, messageId) => { inboxReads.push(sessionId); return readMcpInbox(paths, sessionId, limit, messageId); },
      answerMcpInbox: (messageIds) => answerMcpInbox(paths, messageIds),
      ...exchangeOptions(paths),
    });
    client = connected;
    const response = await workerFetch(`/node/connect?nodeId=${nodeId}`, { headers: { upgrade: "websocket" } });
    const socket = response.webSocket!;
    ws = socket;
    socket.addEventListener("message", (event) => {
      const parsed = parseEnvelope(event.data as string);
      if (parsed.ok) received.push(parsed.envelope);
      chain = chain.then(async () => {
        for (const frame of await connected.onFrame(event.data as string)) socket.send(frame);
      });
    });
    socket.accept();
    try { await vi.waitFor(() => expect(connected.canPublishSessions() && hasMcpCredential(paths)).toBe(true), WAIT); }
    catch (cause) { throw new Error(`synthetic connection failed: authenticated=${connected.authenticated}; frameTypes=${received.map((f) => f.type).join(",")}`, { cause }); }
    await chain;
  };
  await connect();
  const token = (): string => (JSON.parse(fs.readFileSync(paths.mcpCredential, "utf8")) as { token: string }).token;

  const pump = (): void => { chain = chain.then(() => pollMcpIntents(client, paths, inflight, send)); };
  const nativeHook = async (input: Record<string, unknown>, runtime: McpRuntime = "claude-code") => {
    const timer = setInterval(pump, 25);
    try {
      return await processMcpIntentHook(input, root, Date.now(), runtime);
    } finally {
      clearInterval(timer);
    }
  };
  const clients: Client[] = [];
  return {
    nodeId, root, paths, received, sent, inboxReads, nativeHook,
    sendFrame(type, body) { send(JSON.stringify(makeEnvelope(type, body, 0, 0))); },
    nativeAssignment(id) { return readNativeMcpAssignment(nativeHome, id); },
    holdAssignment() { let release!:()=>void;assignmentEntered=false;assignmentGate=new Promise<void>(resolve=>{release=resolve;});return {entered:()=>assignmentEntered,release}; },
    activityIdle() { return (client as unknown as {activityBatch:unknown}).activityBatch === null; },
    async hook(sessionId, toolUseId, tool, input) {
      const output = await nativeHook({ hook_event_name: "PreToolUse", tool_name: `mcp__kherep_messaging__${tool}`,
        session_id: sessionId, tool_use_id: toolUseId, tool_input: input });
      const updated = output?.hookSpecificOutput.updatedInput;
      if (!updated) throw new Error(`hook denied: ${JSON.stringify(output)}`);
      return updated;
    },
    async publishSessions() {
      chain = chain.then(async () => { for (const frame of await client.sessionsSnapshot()) send(frame); });
      await chain;
      const latest = sent.findLast(frame => frame.type === "sessions.snapshot")?.body as { identitySnapshot?: { generation: number } } | undefined;
      if (latest?.identitySnapshot) await vi.waitFor(async () => {
        const generation = await runInDurableObject(registry(), (_instance, state) => state.storage.sql.exec("SELECT identity_generation FROM nodes WHERE id=?", nodeId).one().identity_generation);
        expect(generation).toBe(latest.identitySnapshot!.generation);
      }, WAIT);
    },
    async restart() {
      await chain;
      client.connectionClosed();
      ws.close(1000, "restart");
      await connect();
    },
    async mcp() {
      const bearer = token();
      const instance = new Client({ name: "synthetic-claude-chat", version: "1.0.0" });
      await instance.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        authProvider: { token: async () => bearer }, fetch: (input, init) => handleMcp(new Request(input, init), enabledEnv),
      }));
      clients.push(instance);
      return instance;
    },
    async close() {
      for (const instance of clients) await instance.close();
      await chain;
      const closed = ws.readyState === 3 ? Promise.resolve() : new Promise<void>(resolve => ws.addEventListener("close", () => resolve(), { once: true }));
      ws.close(1000, "done");
      await closed;
      await chain;
      releaseRename();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

// A raw authenticated peer node that accepts messages for one session.
export async function startPeer(): Promise<{ nodeId: string; socket: TestSocket }> {
  const key = await newKey();
  const nodeId = await enroll(key, "synthetic-peer");
  await registry().updateRegistration(nodeId, FACTS, [{ name: "codex", kind: "cli" }], [MESSAGING_CAPABILITY]);
  await registry().replaceSessions(nodeId, [{ sessionId: PEER_SESSION, runtime: "codex", state: "running" }]);
  return { nodeId, socket: await authenticate(nodeId, key) };
}

export function peerSend(socket: TestSocket, to: { nodeId: string; session: string }, text: string): string {
  const messageId = crypto.randomUUID();
  socket.send(makeEnvelope("message.send", { messageId, fromSession: PEER_SESSION, to, text }, 0, 0));
  return messageId;
}

// Collects message.deliver frames until `count` arrived, skipping other frames.
export async function delivered(socket: TestSocket, count: number): Promise<MessageDeliverBody[]> {
  const bodies: MessageDeliverBody[] = [];
  for (let frames = 0; bodies.length < count && frames < 32; frames++) {
    const envelope = await socket.next(WAIT.timeout);
    if (envelope.type === "message.deliver") bodies.push(envelope.body as MessageDeliverBody);
  }
  return bodies;
}

export function claudeMeta(toolUseId: string): Record<string, unknown> {
  return { "claudecode/toolUseId": toolUseId };
}

export function sessionsOf(...ids: string[]): SessionInfo[] {
  return ids.map((sessionId) => ({ sessionId, runtime: "claude-code", state: "busy", name: `${sessionId}-name` }));
}

export { WAIT };
