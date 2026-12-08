import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { makeEnvelope, type SessionInfo } from "../../protocol.mts";
import type { CommandRecord } from "../src/session-store.mts";
import { authenticate, enroll, FACTS, newKey, registry, session, until, type TestSocket } from "./helpers.mts";

function actor(canonical = false): SessionInfo {
  const sessionId = crypto.randomUUID();
  return { sessionId, runtime: "claude-code", kind: "interactive", state: "running",
    ...(canonical ? { canonicalIdentity: { version: 1 as const, source: "claude-list" as const, runtime: "claude-code" as const,
      sessionId, observedAt: Date.now(), lifecycleGeneration: 0 } } : {}) };
}

function projection(nodeId: string) {
  return runInDurableObject(registry(), (_instance, state) => {
    const node = state.storage.sql.exec("SELECT identity_generation, identity_digest FROM nodes WHERE id=?", nodeId).one();
    const rows = state.storage.sql.exec("SELECT session_id, state, canonical_identity, updated_at FROM sessions WHERE node_id=? ORDER BY session_id", nodeId).toArray();
    return { node, rows };
  });
}

async function legacyRegister(socket: TestSocket, seq: number) {
  socket.send(makeEnvelope("register", { facts: FACTS, runtimes: [], capabilities: [] }, seq, 0));
  socket.send(makeEnvelope("directory.get", {}, seq + 1, 0));
  await until(socket, "directory", {});
}

async function completeList(nodeId: string, socket: TestSocket, seq: number, result: SessionInfo[], ok = true) {
  const command = await session(nodeId).enqueue("session.list");
  if (!command.ok) throw new Error("fixture command refused");
  await until(socket, "command", { commandId: command.commandId, command: "session.list" });
  const error = ok ? undefined : "synthetic listing failure";
  const frame = makeEnvelope("command.result", { commandId: command.commandId, ok, result, error }, seq, 0);
  // Run the real receive handler and wait for its ordered side effects, not just
  // for the stored command result (marking it precedes Registry projection).
  await runInDurableObject(session(nodeId), async (instance, state) => {
    const live = state.getWebSockets().filter(ws => ws.readyState === 1);
    expect(live).toHaveLength(1);
    await instance.webSocketMessage(live[0]!, JSON.stringify(frame));
  });
  const commands = await session(nodeId).recentCommands() as unknown as CommandRecord[];
  expect(commands.find(row => row.commandId === command.commandId))
    .toMatchObject({ state: ok ? "done" : "failed", result, error: error ?? null });
}

it("keeps v1 command list results visible without changing the canonical roster while awaiting or committed", async () => {
  const key = await newKey(), nodeId = await enroll(key, "synthetic-command-projection");
  const original = await authenticate(nodeId, key);
  let modern: TestSocket | undefined;
  try {
    await legacyRegister(original, 1);
    const first = actor(true);
    original.send(makeEnvelope("sessions.snapshot", { sessions: [first], identitySnapshot: { version: 1, generation: 41 } }, 3, 0));
    await vi.waitFor(async () => expect((await projection(nodeId)).node.identity_generation).toBe(41));
    const committed = await projection(nodeId);
    expect(committed.node.identity_digest).toEqual(expect.any(String));
    expect(committed.rows).toMatchObject([{ session_id: first.sessionId, canonical_identity: expect.any(String) }]);

    modern = await authenticate(nodeId, key);
    const requestId = crypto.randomUUID();
    modern.send(makeEnvelope("register", { facts: FACTS, runtimes: [], capabilities: [],
      identityPublication: { version: 1, requestId } }, 1, 0));
    const response = (await until(modern, "event", { name: "identity.publication.watermark", requestId })).at(-1)!;
    expect(response.body).toMatchObject({ generation: 41 });
    let seq = 2;
    const results = [[], [actor()], [actor(true)]];
    for (const result of results) {
      await completeList(nodeId, modern, seq++, result);
      expect(await projection(nodeId)).toEqual(committed);
    }

    const next = actor(true);
    modern.send(makeEnvelope("sessions.snapshot", { sessions: [next], identitySnapshot: { version: 1, generation: 42 } }, seq++, 0));
    await vi.waitFor(async () => expect((await projection(nodeId)).node.identity_generation).toBe(42));
    const newer = await projection(nodeId);
    expect(newer.node.identity_digest).not.toBe(committed.node.identity_digest);
    expect(newer.rows).toMatchObject([{ session_id: next.sessionId, canonical_identity: expect.any(String) }]);
    for (const result of results) {
      await completeList(nodeId, modern, seq++, result);
      expect(await projection(nodeId)).toEqual(newer);
    }
  } finally {
    if (original.ws.readyState < 2) original.ws.close();
    modern?.ws.close();
  }
});

it("projects only after explicit v0 registration and never projects failed or stale-token results", async () => {
  const key = await newKey(), nodeId = await enroll(key, "synthetic-legacy-projection");
  const socket = await authenticate(nodeId, key);
  try {
    const empty = await projection(nodeId);
    const visible = actor();
    await completeList(nodeId, socket, 1, [visible]);
    expect(await projection(nodeId)).toEqual(empty);

    await legacyRegister(socket, 2);
    await completeList(nodeId, socket, 4, [visible]);
    const admitted = await projection(nodeId);
    expect(admitted.node).toEqual(empty.node);
    expect(admitted.rows).toMatchObject([{ session_id: visible.sessionId, canonical_identity: null }]);

    await completeList(nodeId, socket, 5, [], false);
    expect(await projection(nodeId)).toEqual(admitted);

    // Model the Registry side of a competing connection winning its token
    // before the old socket's result projection reaches that transaction.
    expect(await registry().beginMessageConnection(nodeId, crypto.randomUUID())).toBe(true);
    await completeList(nodeId, socket, 6, []);
    expect(await projection(nodeId)).toEqual(admitted);
  } finally { socket.ws.close(); }
});
