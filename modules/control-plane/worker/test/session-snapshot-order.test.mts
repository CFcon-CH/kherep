import assert from "node:assert/strict";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

import { makeEnvelope, parseEnvelope, type ClaudeSlotSelection } from "../../protocol.mts";
import { digestMcpArguments, REMOTE_MCP_CAPABILITY, type CodexActivityRegistration } from "../../protocol-mcp.mts";
import { authenticate, enroll, FACTS, newKey, registry, session, until, type TestSocket } from "./helpers.mts";
import { armSnapshotProbe, readSnapshotProbe, releaseSnapshotProbe, type SnapshotPause } from "./session-snapshot-order-fixture.mts";

const probe = {
  arm: (phase: SnapshotPause) => runInDurableObject(registry(), instance => armSnapshotProbe(instance, phase)),
  read: () => runInDurableObject(registry(), instance => readSnapshotProbe(instance)),
  release: () => runInDurableObject(registry(), instance => releaseSnapshotProbe(instance)),
};
const identitySnapshot = (generation: number) => ({ version: 1 as const, generation });
const role = "kherep-lead" as const;

async function observed(predicate: () => Promise<boolean>, timeout = 2500): Promise<boolean> {
  const deadline = Date.now() + timeout;
  do {
    if (await predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 15));
  } while (Date.now() < deadline);
  return false;
}

function selection(): ClaudeSlotSelection {
  const observedAt = Date.now();
  return { slot: role, sessionId: crypto.randomUUID(), promptId: crypto.randomUUID(),
    requestId: crypto.randomUUID(), observedAt, expiresAt: observedAt + 30_000 };
}

const actorRow = (request: ClaudeSlotSelection) => ({
  sessionId: request.sessionId, runtime: "claude-code", state: "reachable-probable", kind: "interactive",
});

async function authenticated(includeClaude = true) {
  const key = await newKey();
  const nodeId = await enroll(key, "synthetic-snapshot-order-node");
  const socket = await authenticate(nodeId, key);
  socket.send(makeEnvelope("register", { facts: { ...FACTS, os: "win32" },
    runtimes: [{ name: includeClaude ? "claude" : "codex", kind: "cli" }], capabilities: ["messaging.v1"] }, 1, 0));
  socket.send(makeEnvelope("directory.get", {}, 2, 0));
  await until(socket, "directory", {});
  return { socket, nodeId };
}

const currentRevision = async () => (await registry().listIntercomSlots()).find(s => s.slot === role)!.revision;

for (const phase of ["prepare", "replace", "legacy"] as const) {
  it("keeps later session writes behind a slot snapshot during " + phase, async () => {
    const { socket, nodeId } = await authenticated();
    const request = selection();
    const actor = actorRow(request);
    const baselineRevision = await currentRevision();
    try {
      const legacy = phase === "legacy" ? await session(nodeId).enqueue("session.list") : null;
      if (legacy?.ok) await until(socket, "command", { commandId: legacy.commandId });
      if (phase === "legacy") expect(legacy?.ok).toBe(true);
      await probe.arm(phase === "legacy" ? "replace" : phase);
      socket.send(makeEnvelope("sessions.snapshot", { sessions: [actor], identitySnapshot: identitySnapshot(41), slotSelection: request }, 3, 0));
      expect(await observed(async () => (await probe.read()).entered)).toBe(true);
      if (legacy?.ok) {
        socket.send(makeEnvelope("command.result", { commandId: legacy.commandId, ok: true,
          result: [{ ...actor, state: "unknown" }] }, 4, 0));
      } else {
        socket.send(makeEnvelope("sessions.snapshot", { sessions: [actor], identitySnapshot: identitySnapshot(42) }, 4, 0));
      }
      socket.send(makeEnvelope("directory.get", {}, 5, 0));
      await until(socket, "directory", {});
      const contender = phase === "legacy" ? null : 42;
      const overtook = await observed(async () => (await probe.read()).observations.some(
        item => item.generation === contender), 1250);
      await probe.release();
      const result = (await until(socket, "event", { kind: "slot-selection", requestId: request.requestId })).at(-1)!.body;
      const laterCommitted = await observed(async () => (await probe.read()).observations.some(
        item => item.generation === contender && item.accepted));
      expect(overtook).toBe(false);
      expect(result).toMatchObject({ outcome: "assigned", revision: baselineRevision + 1 });
      expect(laterCommitted).toBe(true);
      expect((await registry().listSessions()).find(s => s.nodeId === nodeId && s.sessionId === actor.sessionId)?.state)
        .toBe(phase === "legacy" ? "unknown" : "reachable-probable");
    } finally {
      await probe.release();
      socket.ws.close();
    }
  });
}

for (const reason of ["missingCli", "expired", "unknownActor", "olderGeneration"] as const) {
  it("keeps refusing " + reason, async () => {
    const { socket } = await authenticated(reason !== "missingCli");
    const request = selection();
    const present = actorRow(request);
    const baselineRevision = await currentRevision();
    try {
      if (reason === "expired") {
        request.observedAt -= 31_000;
        request.expiresAt -= 31_000;
      }
      const actor = reason === "unknownActor" ? { ...present, state: "unknown" } : present;
      if (reason === "olderGeneration") {
        await probe.arm("prepare");
        socket.send(makeEnvelope("sessions.snapshot", { sessions: [present], identitySnapshot: identitySnapshot(42) }, 3, 0));
        expect(await observed(async () => (await probe.read()).observations.some(
          item => item.generation === 42 && item.accepted))).toBe(true);
        await probe.release();
      }
      socket.send(makeEnvelope("sessions.snapshot", { sessions: [actor], identitySnapshot: identitySnapshot(41), slotSelection: request }, 4, 0));
      const result = (await until(socket, "event", { kind: "slot-selection", requestId: request.requestId })).at(-1)!.body;
      expect(result).toMatchObject({ outcome: "denied", revision: null });
      expect(await currentRevision()).toBe(baselineRevision);
      if (reason === "olderGeneration") {
        const next = selection();
        socket.send(makeEnvelope("sessions.snapshot", { sessions: [actorRow(next)], identitySnapshot: identitySnapshot(43), slotSelection: next }, 5, 0));
        const subsequent = (await until(socket, "event", { kind: "slot-selection", requestId: next.requestId })).at(-1)!.body;
        expect(subsequent).toMatchObject({ outcome: "assigned", revision: baselineRevision + 1 });
      }
    } finally {
      await probe.release();
      socket.ws.close();
    }
  });
}

const preRegistrationError = "current enrolled-node registration is required for self-assignment";

async function codexActivity(generation: number): Promise<CodexActivityRegistration> {
  const sessionId = crypto.randomUUID();
  const slot = "codex-mac";
  return {
    kind: "codex-activity-v1",
    observedAt: Date.now(),
    identitySnapshot: identitySnapshot(generation),
    sessions: [{ sessionId, runtime: "codex", kind: "codex", state: "running" }],
    intent: {
      requestId: crypto.randomUUID(), callId: crypto.randomUUID(), sessionId, threadId: sessionId,
      tool: "assign_self", runtime: "codex", argumentsDigest: await digestMcpArguments({ slot }),
      assignment: { slot, turnId: crypto.randomUUID(),
        native: { sessionId, chatName: "Synthetic activity", originalMain: true, platform: "darwin" } },
    },
  };
}

async function registerCodex(socket: TestSocket, sequence: number) {
  socket.send(makeEnvelope("register", { facts: { ...FACTS, os: "darwin" },
    runtimes: [{ name: "codex", kind: "cli" }], capabilities: [REMOTE_MCP_CAPABILITY] }, sequence, 0));
  socket.send(makeEnvelope("directory.get", {}, sequence + 1, 0));
  return until(socket, "directory", {});
}

function activityFrame(socket: TestSocket, activity: CodexActivityRegistration, sequence: number): void {
  socket.send(makeEnvelope("mcp.intent.register", activity, sequence, 0));
}

it("refuses activity received before registration even if the node registers during the wait", async () => {
  const key = await newKey();
  const nodeId = await enroll(key, "synthetic-late-registration");
  const socket = await authenticate(nodeId, key);
  try {
    await probe.arm("replace");
    socket.send(makeEnvelope("sessions.snapshot", { sessions: [], identitySnapshot: identitySnapshot(41) }, 1, 0));
    expect(await observed(async () => (await probe.read()).entered)).toBe(true);
    const early = await codexActivity(42);
    activityFrame(socket, early, 2);
    const frames = await registerCodex(socket, 3);
    expect((await registry().rotateMcpCredential(nodeId)).ok).toBe(true);
    const immediate = frames.find(frame => frame.type === "mcp.intent.receipt"
      && (frame.body as { requestId?: string }).requestId === early.intent.requestId);
    await probe.release();
    const receipt = immediate ?? (await until(socket, "mcp.intent.receipt", { requestId: early.intent.requestId })).at(-1)!;
    expect(receipt.body).toMatchObject({ ok: false, error: preRegistrationError });
    expect(immediate !== undefined).toBe(true);

    const admitted = await codexActivity(43);
    activityFrame(socket, admitted, 5);
    const result = (await until(socket, "mcp.intent.receipt", { requestId: admitted.intent.requestId })).at(-1)!.body;
    expect(result).toMatchObject({ ok: true });
    expect((await probe.read()).activities).toEqual([admitted.intent.requestId]);
  } finally {
    await probe.release();
    socket.ws.close();
  }
});

it("drops queued activity when its enrolled socket is replaced", async () => {
  const key = await newKey();
  const nodeId = await enroll(key, "synthetic-activity-reconnect");
  const original = await authenticate(nodeId, key);
  let replacement: TestSocket | undefined;
  try {
    await registerCodex(original, 1);
    expect((await registry().rotateMcpCredential(nodeId)).ok).toBe(true);
    await probe.arm("replace");
    original.send(makeEnvelope("sessions.snapshot", { sessions: [], identitySnapshot: identitySnapshot(41) }, 3, 0));
    expect(await observed(async () => (await probe.read()).entered)).toBe(true);
    const superseded = await codexActivity(42);
    activityFrame(original, superseded, 4);
    original.send(makeEnvelope("directory.get", {}, 5, 0));
    await until(original, "directory", {});

    replacement = await authenticate(nodeId, key);
    await registerCodex(replacement, 1);
    await probe.release();
    const admitted = await codexActivity(43);
    activityFrame(replacement, admitted, 3);
    const result = (await until(replacement, "mcp.intent.receipt", { requestId: admitted.intent.requestId })).at(-1)!.body;
    expect(result).toMatchObject({ ok: true });
    expect((await probe.read()).activities).toEqual([admitted.intent.requestId]);
  } finally {
    await probe.release();
    if (original.ws.readyState < 2) original.ws.close();
    if (replacement && replacement.ws.readyState < 2) replacement.ws.close();
  }
});

it("returns a Registry activity decline to the same registered socket", async () => {
  const key = await newKey();
  const nodeId = await enroll(key, "synthetic-activity-decline");
  const socket = await authenticate(nodeId, key);
  try {
    await registerCodex(socket, 1);
    expect((await registry().rotateMcpCredential(nodeId)).ok).toBe(true);
    const accepted = await codexActivity(41);
    activityFrame(socket, accepted, 3);
    await until(socket, "mcp.intent.receipt", { requestId: accepted.intent.requestId, ok: true });

    // A distinct request can carry the same previously observed generation.
    const declined = await codexActivity(41);
    activityFrame(socket, declined, 4);
    const frames = await until(socket, "mcp.intent.receipt", { requestId: declined.intent.requestId });
    expect(frames.at(-1)!.body).toEqual({
      requestId: declined.intent.requestId, ok: false, error: "invalid intent metadata",
    });
    const rows = (await registry().listSessions()).filter(row => row.nodeId === nodeId);
    expect(rows.map(row => row.sessionId)).toEqual([accepted.intent.sessionId]);

    const next = await codexActivity(42);
    activityFrame(socket, next, 5);
    await until(socket, "mcp.intent.receipt", { requestId: next.intent.requestId, ok: true });
  } finally {
    socket.ws.close();
  }
});

it("accepts replacement activity before the previous socket's Registry reply returns", async () => {
  const key = await newKey();
  const nodeId = await enroll(key, "synthetic-inflight-activity-replacement");
  const original = await authenticate(nodeId, key);
  const obsolete = await codexActivity(41);
  let replacement: TestSocket | undefined;
  try {
    await registerCodex(original, 1);
    expect((await registry().rotateMcpCredential(nodeId)).ok).toBe(true);
    await probe.arm("activity");
    activityFrame(original, obsolete, 3);
    expect(await observed(async () => (await probe.read()).waiting)).toBe(true);

    replacement = await authenticate(nodeId, key);
    await registerCodex(replacement, 1);
    const current = await codexActivity(42);
    activityFrame(replacement, current, 3);
    await until(replacement, "mcp.intent.receipt", { requestId: current.intent.requestId, ok: true });
    const beforeRelease = await probe.read();
    expect(beforeRelease.waiting).toBe(true);
    expect(beforeRelease.activities).toEqual([obsolete.intent.requestId, current.intent.requestId]);
    expect(beforeRelease.activityReplies).toEqual([{ requestId: current.intent.requestId, accepted: true }]);

    await probe.release();
    expect(await observed(async () => (await probe.read()).activityReplies.some(
      reply => reply.requestId === obsolete.intent.requestId && reply.accepted))).toBe(true);
    const rows = (await registry().listSessions()).filter(row => row.nodeId === nodeId);
    expect(rows.map(row => row.sessionId)).toEqual([current.intent.sessionId]);
  } finally {
    await probe.release();
    if (original.ws.readyState < 2) original.ws.close();
    if (replacement && replacement.ws.readyState < 2) replacement.ws.close();
  }
});

it("completes a replacement socket selection while the superseded prepare is still waiting", async () => {
  const key = await newKey();
  const nodeId = await enroll(key, "synthetic-slot-reconnect");
  const original = await authenticate(nodeId, key);
  let replacement: TestSocket | undefined;
  const before = await currentRevision();
  const obsolete = selection();
  let obsoleteReceipt = false;
  original.ws.addEventListener("message", event => {
    const frame = parseEnvelope(event.data as string);
    if (frame.ok && frame.envelope.type === "event"
      && (frame.envelope.body as { requestId?: string }).requestId === obsolete.requestId) obsoleteReceipt = true;
  });
  const register = async (socket: TestSocket) => {
    socket.send(makeEnvelope("register", { facts: { ...FACTS, os: "win32" },
      runtimes: [{ name: "claude", kind: "cli" }], capabilities: ["messaging.v1"] }, 1, 0));
    socket.send(makeEnvelope("directory.get", {}, 2, 0));
    await until(socket, "directory", {});
  };
  try {
    await register(original);
    await probe.arm("prepare");
    original.send(makeEnvelope("sessions.snapshot", {
      sessions: [actorRow(obsolete)], identitySnapshot: identitySnapshot(41), slotSelection: obsolete,
    }, 3, 0));
    expect(await observed(async () => (await probe.read()).waiting)).toBe(true);

    replacement = await authenticate(nodeId, key);
    await register(replacement);
    expect((await probe.read()).waiting).toBe(true);
    const next = selection();
    const receipt = until(replacement, "event", { kind: "slot-selection", requestId: next.requestId });
    void receipt.catch(() => {});
    let receivedWhileWaiting = false;
    void receipt.then(() => { receivedWhileWaiting = true; }, () => {});
    replacement.send(makeEnvelope("sessions.snapshot", {
      sessions: [actorRow(next)], identitySnapshot: identitySnapshot(42), slotSelection: next,
    }, 3, 0));
    const finishedBeforeRelease = await observed(async () => receivedWhileWaiting, 1250);
    expect((await probe.read()).waiting).toBe(true);
    await probe.release();
    expect((await receipt).at(-1)!.body).toMatchObject({ outcome: "assigned", revision: before + 1 });
    expect(await observed(async () => !(await probe.read()).waiting)).toBe(true);
    expect((await probe.read()).observations).toEqual([{ generation: 42, accepted: true }]);
    const slot = (await registry().listIntercomSlots()).find(item => item.slot === role)!;
    expect(slot.revision).toBe(before + 1);
    expect(slot.occupant?.sessionId).toBe(next.sessionId);
    const rows = (await registry().listSessions()).filter(row => row.nodeId === nodeId);
    expect(rows.map(row => row.sessionId)).toEqual([next.sessionId]);
    expect(obsoleteReceipt).toBe(false);
    assert.equal(finishedBeforeRelease, true, "replacement receipt waited for the superseded prepare");
  } finally {
    await probe.release();
    if (original.ws.readyState < 2) original.ws.close();
    if (replacement && replacement.ws.readyState < 2) replacement.ws.close();
  }
});

it("refuses a pre-registration slot request without invoking Registry preparation", async () => {
  const key = await newKey();
  const nodeId = await enroll(key, "synthetic-slot-late-registration");
  const socket = await authenticate(nodeId, key);
  const baselineRevision = await currentRevision();
  try {
    await probe.arm("replace");
    socket.send(makeEnvelope("sessions.snapshot", { sessions: [], identitySnapshot: identitySnapshot(41) }, 1, 0));
    expect(await observed(async () => (await probe.read()).entered)).toBe(true);
    const early = selection();
    socket.send(makeEnvelope("sessions.snapshot", {
      sessions: [actorRow(early)], identitySnapshot: identitySnapshot(42), slotSelection: early,
    }, 2, 0));
    socket.send(makeEnvelope("directory.get", {}, 3, 0));
    const beforeRegister = await until(socket, "directory", {});
    const immediate = beforeRegister.find(frame => frame.type === "event"
      && (frame.body as { requestId?: string }).requestId === early.requestId);
    const prepareCalledAtIngress = await observed(async () => (await probe.read()).prepareCalls > 0, 350);
    socket.send(makeEnvelope("register", { facts: { ...FACTS, os: "win32" },
      runtimes: [{ name: "claude", kind: "cli" }], capabilities: ["messaging.v1"] }, 4, 0));
    socket.send(makeEnvelope("directory.get", {}, 5, 0));
    await until(socket, "directory", {});
    await probe.release();
    const refused = immediate ?? (await until(socket, "event", { kind: "slot-selection", requestId: early.requestId })).at(-1)!;
    expect(prepareCalledAtIngress).toBe(false);
    expect(refused.body).toMatchObject({ outcome: "denied", revision: null });
    expect(immediate !== undefined).toBe(true);
    expect(await currentRevision()).toBe(baselineRevision);
    expect((await probe.read()).observations).toEqual([{ generation: 41, accepted: true }]);

    const admitted = selection();
    socket.send(makeEnvelope("sessions.snapshot", {
      sessions: [actorRow(admitted)], identitySnapshot: identitySnapshot(43), slotSelection: admitted,
    }, 6, 0));
    const accepted = (await until(socket, "event", { kind: "slot-selection", requestId: admitted.requestId })).at(-1)!.body;
    expect(accepted).toMatchObject({ outcome: "assigned", revision: baselineRevision + 1 });
    expect((await probe.read()).prepareCalls).toBe(1);
  } finally {
    await probe.release();
    socket.ws.close();
  }
});
