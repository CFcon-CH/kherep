import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { makeEnvelope } from "../../protocol.mts";
import { digestMcpArguments, isCodexActivityRegistration, REMOTE_MCP_CAPABILITY } from "../../protocol-mcp.mts";
import { authenticate, enroll, FACTS, newKey, registry, session, until, type TestSocket } from "./helpers.mts";

const name = "identity.publication.watermark";
const actor = () => ({ runtime: "claude-code", kind: "interactive", state: "running", sessionId: crypto.randomUUID() });
const generationOf = (nodeId: string) => runInDurableObject(registry(), (_registry, state) =>
  state.storage.sql.exec("SELECT identity_generation FROM nodes WHERE id=?", nodeId).one().identity_generation);

async function oldRegister(socket: TestSocket) {
  socket.send(makeEnvelope("register", { facts: { ...FACTS, os: "win32" }, runtimes: [{ name: "claude", kind: "cli" }], capabilities: [] }, 1, 0));
  socket.send(makeEnvelope("directory.get", {}, 2, 0));
  await until(socket, "directory", {});
}
function offer(socket: TestSocket, requestId: string, seq = 1) {
  socket.send(makeEnvelope("register", { facts: { ...FACTS, os: "win32" }, runtimes: [{ name: "claude", kind: "cli" }], capabilities: [],
    identityPublication: { version: 1, requestId, syntheticExtra: "never echo" } }, seq, 0));
}
async function watermark(socket: TestSocket, requestId: string, generation: number | null) {
  const response = (await until(socket, "event", { name, requestId })).at(-1)!;
  expect(response.body).toEqual({ name, version: 1, requestId, generation });
}

it("reads the committed watermark at the new registration and keeps the existing snapshot replay and slot CAS", async () => {
  const key = await newKey(), nodeId = await enroll(key, "synthetic-watermark");
  const first = await authenticate(nodeId, key), firstActor = actor();
  let next: TestSocket | undefined;
  try {
    await oldRegister(first);
    first.send(makeEnvelope("sessions.snapshot", { sessions: [firstActor], identitySnapshot: { version: 1, generation: 41 } }, 3, 0));
    await vi.waitFor(async () => expect(await generationOf(nodeId)).toBe(41));
    next = await authenticate(nodeId, key);
    const requestId = crypto.randomUUID();
    offer(next, requestId);
    await watermark(next, requestId, 41);

    const freshActor = actor(), population = { sessions: [freshActor], identitySnapshot: { version: 1, generation: 42 } };
    const earlyObserved = Date.now(), earlyRequest = crypto.randomUUID();
    next.send(makeEnvelope("sessions.snapshot", { ...population, slotSelection: {
      slot: "kherep-lead", sessionId: freshActor.sessionId, promptId: crypto.randomUUID(), requestId: earlyRequest,
      observedAt: earlyObserved, expiresAt: earlyObserved + 30_000,
    } }, 2, 0));
    expect((await until(next, "event", { requestId: earlyRequest })).at(-1)!.body)
      .toEqual({ kind: "slot-selection", requestId: earlyRequest, slot: "kherep-lead", outcome: "denied", revision: null });
    expect(await generationOf(nodeId)).toBe(41);
    expect((await registry().listSessions()).filter(row => row.nodeId === nodeId).map(row => row.sessionId)).toEqual([firstActor.sessionId]);
    next.send(makeEnvelope("sessions.snapshot", population, 3, 0));
    await vi.waitFor(async () => expect(await generationOf(nodeId)).toBe(42));
    next.send(makeEnvelope("sessions.snapshot", population, 4, 0));
    next.send(makeEnvelope("sessions.snapshot", { ...population, sessions: [actor()] }, 5, 0));
    expect((await until(next, "error", { error: "IDENTITY_SNAPSHOT_REJECTED" })).at(-1)!.body)
      .toEqual({ error: "IDENTITY_SNAPSHOT_REJECTED" });
    expect(await generationOf(nodeId)).toBe(42);
    expect((await registry().listSessions()).filter(row => row.nodeId === nodeId).map(row => row.sessionId)).toEqual([freshActor.sessionId]);

    const observedAt = Date.now(), slot = "kherep-lead";
    const before = (await registry().listIntercomSlots()).find(row => row.slot === slot)!.revision;
    const selectionId = crypto.randomUUID();
    next.send(makeEnvelope("sessions.snapshot", { ...population, slotSelection: {
      slot, sessionId: freshActor.sessionId, promptId: crypto.randomUUID(), requestId: selectionId,
      observedAt, expiresAt: observedAt + 30_000,
    } }, 6, 0));
    expect((await until(next, "event", { requestId: selectionId })).at(-1)!.body)
      .toEqual({ kind: "slot-selection", requestId: selectionId, slot, outcome: "assigned", revision: before + 1 });
  } finally {
    if (first.ws.readyState < 2) first.ws.close();
    next?.ws.close();
  }
});

it("reports null for a prior enrolled node that committed a headerless roster", async () => {
  const key = await newKey(), nodeId = await enroll(key, "synthetic-headerless-watermark");
  const first = await authenticate(nodeId, key), legacyActor = actor();
  let next: TestSocket | undefined;
  try {
    await oldRegister(first);
    first.send(makeEnvelope("sessions.snapshot", { sessions: [legacyActor] }, 3, 0));
    await vi.waitFor(async () => expect((await registry().listSessions()).some(row => row.sessionId === legacyActor.sessionId)).toBe(true));
    expect(await generationOf(nodeId)).toBeNull();
    next = await authenticate(nodeId, key);
    const requestId = crypto.randomUUID();
    offer(next, requestId);
    await watermark(next, requestId, null);
  } finally {
    if (first.ws.readyState < 2) first.ws.close();
    next?.ws.close();
  }
});

it("gates Codex activity on a committed ordinary snapshot on the same negotiated socket", async () => {
  const key = await newKey(), nodeId = await enroll(key, "synthetic-codex-publication-gate");
  const socket = await authenticate(nodeId, key);
  try {
    const requestId = crypto.randomUUID();
    socket.send(makeEnvelope("register", { facts: { ...FACTS, os: "darwin" },
      runtimes: [{ name: "codex", kind: "cli" }], capabilities: [REMOTE_MCP_CAPABILITY],
      identityPublication: { version: 1, requestId } }, 1, 0));
    await watermark(socket, requestId, null);
    expect((await registry().rotateMcpCredential(nodeId)).ok).toBe(true);
    const sessionId = crypto.randomUUID(), slot = "codex-mac";
    const activity = {
      kind: "codex-activity-v1", observedAt: Date.now(), identitySnapshot: { version: 1, generation: 2 },
      sessions: [{ sessionId, runtime: "codex", kind: "codex", state: "running" }],
      intent: { requestId: crypto.randomUUID(), callId: crypto.randomUUID(), sessionId, threadId: sessionId,
        tool: "assign_self", runtime: "codex", argumentsDigest: await digestMcpArguments({ slot }),
        assignment: { slot, turnId: crypto.randomUUID(),
          native: { sessionId, chatName: "Synthetic activity", originalMain: true, platform: "darwin" } } },
    };
    expect(isCodexActivityRegistration(activity)).toBe(true);
    socket.send(makeEnvelope("mcp.intent.register", activity, 2, 0));
    expect((await until(socket, "mcp.intent.receipt", { requestId: activity.intent.requestId })).at(-1)!.body)
      .toEqual({ requestId: activity.intent.requestId, ok: false, error: "current enrolled-node registration is required for self-assignment" });
    expect(await generationOf(nodeId)).toBeNull();
    expect((await registry().listSessions()).some(row => row.nodeId === nodeId)).toBe(false);

    socket.send(makeEnvelope("sessions.snapshot", { sessions: [], identitySnapshot: { version: 1, generation: 1 } }, 3, 0));
    await vi.waitFor(async () => expect(await generationOf(nodeId)).toBe(1));
    socket.send(makeEnvelope("mcp.intent.register", activity, 4, 0));
    expect((await until(socket, "mcp.intent.receipt", { requestId: activity.intent.requestId })).at(-1)!.body)
      .toMatchObject({ requestId: activity.intent.requestId, ok: true });
    expect(await generationOf(nodeId)).toBe(2);
    expect((await registry().listSessions()).some(row => row.sessionId === sessionId)).toBe(true);
  } finally { socket.ws.close(); }
});

it("keeps ordinary rollback wire errors generic and logs one fixed reason per category", async () => {
  const key = await newKey(), nodeId = await enroll(key, "synthetic-ordinary-denials");
  const socket = await authenticate(nodeId, key), current = actor();
  try {
    await oldRegister(socket);
    socket.send(makeEnvelope("sessions.snapshot", { sessions: [current], identitySnapshot: { version: 1, generation: 10 } }, 3, 0));
    await vi.waitFor(async () => expect(await generationOf(nodeId)).toBe(10));
    const logs = await runInDurableObject(session(nodeId), async (instance, state) => {
      const log = vi.spyOn(console, "log");
      try {
        const server = state.getWebSockets()[0];
        for (const [seq, generation] of [[4, 9], [5, 9], [6, 10]]) {
          await instance.webSocketMessage(server, JSON.stringify(makeEnvelope("sessions.snapshot",
            { sessions: [actor()], identitySnapshot: { version: 1, generation } }, seq, 0)));
        }
        expect(state.storage.sql.exec("SELECT key FROM meta WHERE key LIKE 'snapshotDenialAt:%' ORDER BY key").toArray())
          .toEqual([{ key: "snapshotDenialAt:identity-generation-conflict" }, { key: "snapshotDenialAt:identity-generation-rollback" }]);
        return log.mock.calls.filter(([line]) => line?.event === "intercom.sessions-snapshot.denied");
      } finally { log.mockRestore(); }
    });
    for (let i = 0; i < 3; i++) {
      expect((await until(socket, "error", { error: "IDENTITY_SNAPSHOT_REJECTED" })).at(-1)!.body)
        .toEqual({ error: "IDENTITY_SNAPSHOT_REJECTED" });
    }
    expect(logs).toEqual([
      [{ event: "intercom.sessions-snapshot.denied", reason: "identity-generation-rollback" }],
      [{ event: "intercom.sessions-snapshot.denied", reason: "identity-generation-conflict" }],
    ]);
    expect(await generationOf(nodeId)).toBe(10);
    expect((await registry().listSessions()).filter(row => row.nodeId === nodeId).map(row => row.sessionId)).toEqual([current.sessionId]);
  } finally { socket.ws.close(); }
});
