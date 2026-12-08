import assert from "node:assert/strict";
import fs from "node:fs";
import test, { type TestContext } from "node:test";

import { parseEnvelope, type Envelope, type SessionInfo } from "../protocol.mts";
import { NodeClient } from "./client.mts";
import { SESSIONS_INTERVAL_MS } from "./daemon.mts";
import { AUTH_OK, command, flush, intakeHarness, type FakeSocket } from "./daemon-intake-fixture.mts";
import { DIRECTORY_INTERVAL_MS, EXCHANGE_INTERVAL_MS } from "./exchange.mts";

type Harness = ReturnType<typeof intakeHarness>;

function sessions(h: Harness, sessionId: string): SessionInfo[] {
  return [{ runtime: "claude", sessionId, state: "running", cwd: h.paths.dir }];
}

function snapshots(socket: FakeSocket): string[][] {
  return socket.sent.filter(frame => frame.type === "sessions.snapshot")
    .map(frame => (frame.body as { sessions: SessionInfo[] }).sessions.map(row => row.sessionId));
}

function interval(h: Harness, milliseconds: number, registration = -1): () => void {
  const tick = h.timers.get(milliseconds)?.at(registration);
  assert.ok(tick, "the socket registered its interval");
  return tick;
}

async function initialListing(h: Harness): Promise<FakeSocket> {
  await flush();
  const socket = h.socket();
  socket.message(AUTH_OK);
  await flush();
  assert.equal(h.listings(), 1, "authentication started the initial listing");
  assert.deepEqual(snapshots(socket), []);
  return socket;
}

async function ready(t: TestContext): Promise<{ h: Harness; socket: FakeSocket }> {
  const h = intakeHarness(t);
  const socket = await initialListing(h);
  h.release(sessions(h, "initial-session"));
  await flush();
  assert.deepEqual(snapshots(socket), [["initial-session"]]);
  return { h, socket };
}

async function holdListCommand(h: Harness, socket: FakeSocket): Promise<void> {
  const previous = h.listings();
  socket.message(command(1, "session.list"));
  await flush();
  assert.equal(h.listings(), previous + 1, "the command reached its held listing");
  assert.ok(!socket.sent.some(frame => frame.type === "command.result"));
}

test("a pending periodic listing coalesces the next snapshot tick", async t => {
  const { h, socket } = await ready(t);
  // Snapshot polling is registered first. The directory tick has the same period.
  const tick = interval(h, SESSIONS_INTERVAL_MS, 0);

  tick();
  await flush();
  assert.equal(h.listings(), 2);
  tick();
  await flush();
  assert.equal(h.listings(), 2, "the pending listing owns both ticks");
  assert.deepEqual(snapshots(socket), [["initial-session"]]);

  h.release(sessions(h, "periodic-session"));
  await flush();
  assert.equal(snapshots(socket).length, 2);
  assert.ok(snapshots(socket)[1].includes("periodic-session"));

  tick();
  await flush();
  assert.equal(h.listings(), 3);
  h.release(sessions(h, "next-session"));
  await flush();
  assert.equal(snapshots(socket).length, 3);
  assert.ok(snapshots(socket)[2].includes("next-session"));
});

test("retiring a connection drops its queued exchange while the replacement can run", async t => {
  const { h, socket } = await ready(t);
  const refresh = NodeClient.prototype.refreshPolicy;
  const refreshes = t.mock.method(NodeClient.prototype, "refreshPolicy", function(this: NodeClient, ...args: Parameters<typeof refresh>) {
    return refresh.apply(this, args);
  });
  await holdListCommand(h, socket);
  const calls = refreshes.mock.callCount();
  interval(h, EXCHANGE_INTERVAL_MS)();
  await flush();
  assert.equal(refreshes.mock.callCount(), calls, "the old exchange is still queued behind the command");

  const replacement = await h.reconnect();
  assert.notEqual(replacement, socket);
  h.release(sessions(h, "old-command"));
  await flush();
  assert.equal(refreshes.mock.callCount(), calls, "the retired exchange did not begin its policy refresh");

  replacement.message(AUTH_OK);
  await flush();
  h.release(sessions(h, "replacement-initial"));
  await flush();
  assert.ok(snapshots(replacement)[0]?.includes("replacement-initial"));
  const replacementCalls = refreshes.mock.callCount();
  interval(h, EXCHANGE_INTERVAL_MS)();
  await flush();
  assert.equal(refreshes.mock.callCount(), replacementCalls + 1, "the replacement enters its own exchange round");
});

test("a completed command does not send or consume a wire sequence while the socket closes", async t => {
  const { h, socket } = await ready(t);
  const onFrame = NodeClient.prototype.onFrame;
  const outcomes: Envelope[] = [];
  t.mock.method(NodeClient.prototype, "onFrame", async function(this: NodeClient, ...args: Parameters<typeof onFrame>) {
    const frames = await onFrame.apply(this, args);
    for (const frame of frames) {
      const parsed = parseEnvelope(frame);
      if (parsed.ok && (parsed.envelope.type === "command.ack" || parsed.envelope.type === "command.result")) {
        outcomes.push(parsed.envelope);
      }
    }
    return frames;
  });
  await holdListCommand(h, socket);
  const sentBeforeClose = socket.sent.length;
  socket.beginClosing();
  h.release(sessions(h, "completed-command"));
  await flush();
  assert.deepEqual(outcomes.map(frame => frame.type), ["command.ack", "command.result"]);
  assert.ok(outcomes.every(frame => (frame.body as { commandId: string }).commandId === "c1"));
  assert.equal((outcomes[1].body as { ok: boolean }).ok, true);
  assert.equal(socket.sent.length, sentBeforeClose, "the computed response never reached the transport");

  const replacement = await h.reconnect();
  replacement.message(AUTH_OK);
  await flush();
  h.release(sessions(h, "replacement-initial"));
  await flush();
  interval(h, DIRECTORY_INTERVAL_MS)();
  await flush();
  const last = replacement.sent.at(-1);
  assert.equal(last?.type, "directory.get");
  const sequenced = (peer: FakeSocket) => peer.sent.filter(frame => frame.seq > 0).length;
  assert.equal(last?.seq, sequenced(socket) + sequenced(replacement));
});

test("an initial listing that completes while its socket closes is discarded", async t => {
  const h = intakeHarness(t);
  const seed = fs.readFileSync(h.paths.sessions, "utf8");
  const socket = await initialListing(h);
  socket.beginClosing();
  h.release(sessions(h, "retired-listing"));
  await flush();
  assert.deepEqual(snapshots(socket), []);
  assert.equal(fs.readFileSync(h.paths.sessions, "utf8"), seed, "the retired listing did not change the established projection");

  const replacement = await h.reconnect();
  replacement.message(AUTH_OK);
  await flush();
  assert.equal(h.listings(), 2);
  h.release(sessions(h, "replacement-listing"));
  await flush();
  assert.deepEqual(snapshots(replacement), [["replacement-listing"]]);
  assert.notEqual(fs.readFileSync(h.paths.sessions, "utf8"), seed, "the replacement recorded its snapshot");
});
