import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";

import { makeEnvelope, parseEnvelope, type ClaudeSlotResult, type ClaudeSlotSelection } from "../../protocol.mts";
import { CONTROL_PLANE_SESSION, MESSAGING_CAPABILITY } from "../../protocol-messages.mts";
import { replaceIntercomSlot } from "../src/intercom-slots.mts";
import { staleSlotObservationAge } from "../src/slot-selection-diagnostics.mts";
import { armSnapshotProbe, readSnapshotProbe, releaseSnapshotProbe } from "./session-snapshot-order-fixture.mts";
import { authenticate, enroll, FACTS, newKey, registry, session, until } from "./helpers.mts";

const event = "intercom.slot-selection.denied";

function selection(): ClaudeSlotSelection {
  const observedAt = Date.now();
  return { slot: "kherep-lead", sessionId: crypto.randomUUID(), promptId: crypto.randomUUID(),
    requestId: crypto.randomUUID(), observedAt, expiresAt: observedAt + 30_000 };
}

const actor = (request: ClaudeSlotSelection, state = "running") => ({
  sessionId: request.sessionId, runtime: "claude-code", kind: "interactive", state,
});
const snapshot = (generation: number) => ({ version: 1 as const, generation });
const body = (request: ClaudeSlotSelection, outcome: ClaudeSlotResult["outcome"], revision: number | null) => ({
  kind: "slot-selection", requestId: request.requestId, slot: request.slot, outcome, revision,
});

async function connected(runtime: string | null = "claude", additionalRuntimes: string[] = []) {
  const key = await newKey(), nodeId = await enroll(key, `synthetic-slot-diagnostics-${crypto.randomUUID()}`);
  const socket = await authenticate(nodeId, key);
  if (runtime) {
    socket.send(makeEnvelope("register", { facts: { ...FACTS, os: "win32" },
      runtimes: [runtime, ...additionalRuntimes].map(name => ({ name, kind: "cli" })), capabilities: [MESSAGING_CAPABILITY] }, 1, 0));
    socket.send(makeEnvelope("directory.get", {}, 2, 0));
    await until(socket, "directory", {});
  }
  return { nodeId, socket };
}

// Drive the actual server-side WebSocket entry point with its enrolled socket.
// Awaiting it here lets tests capture logs and send order within the same isolate.
async function observe(nodeId: string, run: (
  send: (seq: number, payload: Record<string, unknown>) => Promise<void>,
  server: WebSocket,
) => Promise<void>, throwOnLog = false) {
  return runInDurableObject(session(nodeId), async (instance, state) => {
    const server = state.getWebSockets()[0];
    const log = vi.spyOn(console, "log");
    if (throwOnLog) log.mockImplementation(value => {
      if (value?.event === event) throw new Error("synthetic log failure");
    });
    try {
      await run((seq, payload) => instance.webSocketMessage(server,
        JSON.stringify(makeEnvelope("sessions.snapshot", payload, seq, 0))), server);
      return log.mock.calls.filter(([line]) => line?.event === event);
    } finally {
      log.mockRestore();
    }
  });
}

it.each([
  { runtime: null, reason: "registration_not_accepted", state: "unknown", kind: "interactive" },
  { runtime: "codex", reason: "prepare_claude_cli_missing", state: "unknown", kind: "interactive" },
  { runtime: "claude", reason: "finish_actor_state_ineligible", state: "unknown", kind: "interactive", detail: { observedState: "unknown" } },
  { runtime: "claude", reason: "finish_actor_state_ineligible", state: "unclassified state", kind: "background", detail: { observedState: "other" } },
  { runtime: "claude", reason: "finish_actor_kind_ineligible", state: "running", kind: "background", detail: { observedKind: "background" } },
  { runtime: "claude", reason: "finish_actor_kind_ineligible", state: "running", kind: "unclassified kind", detail: { observedKind: "other" } },
])("sends one unchanged denial and logs only bounded fields for $reason ($state, $kind)", async ({ runtime, reason, state, kind, detail }) => {
  const { nodeId, socket } = await connected(runtime);
  const request = selection();
  try {
    const lines = await observe(nodeId, async send => {
      await send(3, { sessions: [{ ...actor(request, state), kind }], identitySnapshot: snapshot(1), slotSelection: request });
    });
    expect((await until(socket, "event", { requestId: request.requestId })).at(-1)!.body)
      .toEqual(body(request, "denied", null));
    expect(lines).toEqual([[{ event, reason, ...detail }]]);
  } finally {
    socket.ws.close();
  }
});

it.each([
  { runtime: null, reason: "finish_actor_missing" },
  { runtime: "codex", reason: "finish_actor_runtime_ineligible" },
])("denies once without changing the held slot for $reason", async ({ runtime, reason }) => {
  // This runtime slot exercises the same finish checks without publishing lead notices.
  const holder = { ...selection(), slot: "claude-windows" as const };
  const request = { ...selection(), slot: holder.slot };
  const slot = async () => (await registry().listIntercomSlots()).find(row => row.slot === holder.slot)!;
  const initial = await slot();
  const { nodeId, socket } = await connected("claude", ["codex"]);
  try {
    let held = initial;
    const lines = await observe(nodeId, async (send, server) => {
      await send(3, { sessions: [actor(holder), actor(request)], identitySnapshot: snapshot(1), slotSelection: holder });
      expect((await registry().listSessions()).filter(row => row.nodeId === nodeId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ sessionId: request.sessionId, runtime: "claude-code" }),
      ]));
      held = await slot();
      expect(held).toMatchObject({ revision: initial.revision + 1, occupant: { nodeId, sessionId: holder.sessionId } });

      const sent = vi.spyOn(server, "send");
      try {
        const sessions = [actor(holder)];
        if (runtime !== null) sessions.push({ ...actor(request), runtime, kind: "codex" });
        await send(4, { sessions, identitySnapshot: snapshot(2), slotSelection: request });
        const decisions = sent.mock.calls.flatMap(([value]) => {
          if (typeof value !== "string") return [];
          const frame = parseEnvelope(value);
          if (!frame.ok || frame.envelope.type !== "event") return [];
          const decision = frame.envelope.body as { kind?: string };
          return decision.kind === "slot-selection" ? [decision] : [];
        });
        expect(decisions).toEqual([body(request, "denied", null)]);
      } finally {
        sent.mockRestore();
      }
    });
    expect((await until(socket, "event", { requestId: request.requestId })).at(-1)!.body)
      .toEqual(body(request, "denied", null));
    expect(lines).toEqual([[{ event, reason }]]);
    expect(await slot()).toEqual(held);
    const updated = (await registry().listSessions()).find(row => row.nodeId === nodeId && row.sessionId === request.sessionId);
    if (runtime === null) expect(updated).toBeUndefined();
    else expect(updated).toMatchObject({ runtime, kind: "codex", state: "running" });
  } finally {
    try {
      const current = await slot();
      if (current.occupant?.nodeId === nodeId) {
        const restored = await runInDurableObject(registry(), (_instance, state) =>
          replaceIntercomSlot(state.storage.sql, holder.slot, current.revision, initial.occupant));
        expect(restored).toBe(current.revision + 1);
      }
      expect((await slot()).occupant).toEqual(initial.occupant);
    } finally {
      socket.ws.close();
    }
  }
});

// Current wire requests expire within 30 seconds, before this older-age
// branch can be reached. Verify the classifier without bypassing that guard.
it.each([
  [60_001, "60-120s"], [120_000, "60-120s"], [120_001, "120-600s"],
  [600_000, "120-600s"], [600_001, "gt600s"],
])("bounds observations aged %ims to %s", (age, bucket) => {
  expect(staleSlotObservationAge(age)).toBe(bucket);
});

it("keeps snapshot-rejection details private to selection", async () => {
  const { nodeId, socket } = await connected();
  const request = selection();
  try {
    const lines = await observe(nodeId, async send => {
      await send(3, { sessions: [], identitySnapshot: snapshot(2) });
      await send(4, { sessions: [], identitySnapshot: snapshot(1) });
      await send(5, { sessions: [actor(request)], identitySnapshot: snapshot(1), slotSelection: request });
    });
    expect((await until(socket, "error", {})).at(-1)!.body).toEqual({ error: "IDENTITY_SNAPSHOT_REJECTED" });
    expect((await until(socket, "event", { requestId: request.requestId })).at(-1)!.body)
      .toEqual(body(request, "denied", null));
    expect(lines).toEqual([[{ event, reason: "snapshot_generation_rollback" }]]);
  } finally {
    socket.ws.close();
  }
});

it("isolates a throwing log sink from the denial, later writes, replay and lead notices", async () => {
  const { nodeId, socket } = await connected();
  const first = selection(), declined = selection(), next = selection();
  const replay = { ...next, requestId: crypto.randomUUID() };
  const before = (await registry().listIntercomSlots()).find(row => row.slot === first.slot)!.revision;
  try {
    const lines = await observe(nodeId, async send => {
      await send(3, { sessions: [actor(first)], identitySnapshot: snapshot(1), slotSelection: first });
      // Pending writes on the same connection still run in generation order.
      await Promise.all([
        send(4, { sessions: [actor(declined, "unknown")], identitySnapshot: snapshot(2), slotSelection: declined }),
        send(5, { sessions: [actor(next)], identitySnapshot: snapshot(3), slotSelection: next }),
      ]);
      await send(6, { sessions: [], identitySnapshot: snapshot(4), slotSelection: replay });
    }, true);
    expect(lines).toEqual([[{ event, reason: "finish_actor_state_ineligible", observedState: "unknown" }]]);
    for (const [request, outcome, revision] of [
      [first, "assigned", before + 1], [declined, "denied", null],
      [next, "assigned", before + 2], [replay, "assigned", before + 2],
    ] as const) {
      const frames = await until(socket, "event", { requestId: request.requestId });
      expect(frames.at(-1)!.body).toEqual(body(request, outcome, revision));
      if (request === next) expect(frames.some(frame => frame.type === "message.deliver")).toBe(false);
    }
    const slot = (await registry().listIntercomSlots()).find(row => row.slot === next.slot)!;
    expect(slot).toMatchObject({ revision: before + 2, occupant: { sessionId: next.sessionId } });
    const rows = (await registry().listSessions()).filter(row => row.nodeId === nodeId);
    expect(rows.map(row => row.sessionId)).toEqual([next.sessionId]);
    const noticeCount = await runInDurableObject(registry(), (_instance, state) =>
      state.storage.sql.exec("SELECT 1 FROM messages WHERE from_session=? AND to_node=?", CONTROL_PLANE_SESSION, nodeId).toArray().length);
    expect(noticeCount).toBe(2);
  } finally {
    socket.ws.close();
  }
});

it("does not log when the denied frame fails to send", async () => {
  const { nodeId, socket } = await connected(null);
  const request = selection();
  try {
    const lines = await observe(nodeId, async (send, server) => {
      const sendFailure = vi.spyOn(server, "send").mockImplementation(() => { throw new Error("synthetic send failure"); });
      try {
        await expect(send(3, { sessions: [], slotSelection: request })).rejects.toThrow("synthetic send failure");
      } finally {
        sendFailure.mockRestore();
      }
    });
    expect(lines).toEqual([]);
  } finally {
    socket.ws.close();
  }
});

it("reports an unconfirmed finish without exposing the transaction error", async () => {
  const { nodeId, socket } = await connected();
  const request = selection();
  const before = (await registry().listIntercomSlots()).find(row => row.slot === request.slot)!;
  const receiptCount = () => runInDurableObject(registry(), (_instance, state) =>
    state.storage.sql.exec("SELECT 1 FROM audit WHERE action='intercom.claude-selection'").toArray().length);
  const receipts = await receiptCount();
  const trigger = (sql: string) => runInDurableObject(registry(), (_instance, state) => { state.storage.sql.exec(sql); });
  try {
    await trigger("CREATE TRIGGER fail_selection_receipt BEFORE INSERT ON audit WHEN NEW.action='intercom.claude-selection' BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END");
    const lines = await observe(nodeId, async send => {
      await send(3, { sessions: [actor(request)], identitySnapshot: snapshot(1), slotSelection: request });
    });
    expect((await until(socket, "event", { requestId: request.requestId })).at(-1)!.body)
      .toEqual(body(request, "denied", null));
    expect((await registry().listIntercomSlots()).find(row => row.slot === request.slot)).toEqual(before);
    expect(await receiptCount()).toBe(receipts);
    expect(lines).toEqual([[{ event, reason: "finish_unconfirmed" }]]);
  } finally {
    await trigger("DROP TRIGGER IF EXISTS fail_selection_receipt");
    socket.ws.close();
  }
});

it("keeps a numeric CAS conflict and its receipt replay quiet", async () => {
  const { nodeId, socket } = await connected();
  const request = selection(), replay = { ...request, requestId: crypto.randomUUID() };
  const before = (await registry().listIntercomSlots()).find(row => row.slot === request.slot)!.revision;
  const release = () => runInDurableObject(registry(), instance => releaseSnapshotProbe(instance));
  try {
    await runInDurableObject(registry(), instance => armSnapshotProbe(instance, "prepare"));
    const lines = await observe(nodeId, async send => {
      const pending = send(3, { sessions: [actor(request)], identitySnapshot: snapshot(1), slotSelection: request });
      void pending.catch(() => {});
      try {
        await vi.waitFor(async () => {
          const waiting = await runInDurableObject(registry(), instance => readSnapshotProbe(instance).waiting);
          expect(waiting).toBe(true);
        }, { timeout: 2_500 });
        const advanced = await runInDurableObject(registry(), (_instance, state) =>
          replaceIntercomSlot(state.storage.sql, request.slot, before, null));
        expect(advanced).toBe(before + 1);
      } finally {
        await release();
        await pending;
      }
      await send(4, { sessions: [], identitySnapshot: snapshot(2), slotSelection: replay });
    });
    for (const attempt of [request, replay]) {
      expect((await until(socket, "event", { requestId: attempt.requestId })).at(-1)!.body)
        .toEqual(body(attempt, "conflict", before + 1));
    }
    expect(lines).toEqual([]);
  } finally {
    await release();
    socket.ws.close();
  }
});

it("sends and logs nothing for a frame carrying a superseded socket token", async () => {
  const { nodeId, socket } = await connected();
  const request = selection();
  try {
    const lines = await observe(nodeId, async (send, server) => {
      const attachment = server.deserializeAttachment();
      const sent = vi.spyOn(server, "send");
      try {
        server.serializeAttachment({ ...attachment, connectionToken: crypto.randomUUID() });
        await send(3, { sessions: [], slotSelection: request });
        expect(sent).not.toHaveBeenCalled();
      } finally {
        server.serializeAttachment(attachment);
        sent.mockRestore();
      }
    });
    expect(lines).toEqual([]);
  } finally {
    socket.ws.close();
  }
});

it("reports an unconfirmed finish when alarm scheduling fails after commit", async () => {
  const { nodeId, socket } = await connected();
  const first = selection(), next = selection(), replay = { ...next, requestId: crypto.randomUUID() };
  const before = (await registry().listIntercomSlots()).find(row => row.slot === first.slot)!.revision;
  let restoreAlarm = () => {};
  try {
    const lines = await observe(nodeId, async send => {
      await send(3, { sessions: [actor(first)], identitySnapshot: snapshot(1), slotSelection: first });
      await runInDurableObject(registry(), (_instance, state) => {
        const alarm = vi.spyOn(state.storage, "getAlarm").mockRejectedValueOnce(new Error("synthetic alarm failure"));
        restoreAlarm = () => { alarm.mockRestore(); };
      });
      await send(4, { sessions: [actor(next)], identitySnapshot: snapshot(2), slotSelection: next });
      await send(5, { sessions: [], identitySnapshot: snapshot(3), slotSelection: replay });
    });
    for (const [request, outcome, revision] of [
      [first, "assigned", before + 1], [next, "denied", null], [replay, "assigned", before + 2],
    ] as const) {
      expect((await until(socket, "event", { requestId: request.requestId })).at(-1)!.body)
        .toEqual(body(request, outcome, revision));
    }
    expect((await registry().listIntercomSlots()).find(row => row.slot === next.slot))
      .toMatchObject({ revision: before + 2, occupant: { sessionId: next.sessionId } });
    expect(lines).toEqual([[{ event, reason: "finish_unconfirmed" }]]);
  } finally {
    restoreAlarm();
    socket.ws.close();
  }
});
