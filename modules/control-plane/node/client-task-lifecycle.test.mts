import assert from "node:assert/strict";
import test from "node:test";

import { makeEnvelope, parseEnvelope, type MessageType } from "../protocol.mts";
import type { TaskControlExecuteBody, TaskControlResultReceiptBody } from "../protocol-task-control.mts";
import { NodeClient, type ClientOptions } from "./client.mts";
import { generateIdentity } from "./identity.mts";
import { DEFAULT_POLICY } from "./policy.mts";

const NODE = "00000000-0000-4000-8000-0000000000aa";
const PEER = "00000000-0000-4000-8000-0000000000bb";
const id = (n: number) => `10000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const frame = (type: MessageType, body: object, seq = 0) => JSON.stringify(makeEnvelope(type, body, seq, 0));
const auth = frame("event", { name: "auth.ok" });

function fixture(options: Partial<ClientOptions> = {}) {
  const log: string[] = [];
  const node = new NodeClient({
    nodeId: NODE, identity: generateIdentity(), policy: DEFAULT_POLICY,
    handlers: { "node.status": async () => ({ ready: true }), "runtime.list": async () => [], "session.list": async () => [] },
    facts: () => ({ hostname: "synthetic.example.invalid", os: "linux", arch: "x64", cpus: 1, memoryBytes: 1 }),
    runtimes: async () => [], sessions: async () => [], storeMessage: () => assert.fail("unexpected message delivery"),
    log: line => log.push(line), ...options,
  });
  return { node, log };
}

function decode(frames: string[]) {
  return frames.map(raw => {
    const parsed = parseEnvelope(raw);
    assert.ok(parsed.ok);
    const { type, body, ack } = parsed.envelope;
    return { type, body, ack };
  });
}

function execute(operationId: string): TaskControlExecuteBody {
  return {
    name: "task.control.execute", operationId, requestId: id(2), taskId: id(3),
    action: "status", ownerNodeId: PEER, targetNodeId: NODE, runtime: "codex",
    origin: { kind: "source-request", sourceRequestId: id(4) }, grantVersion: 1,
  };
}

test("task reports and control queries resume only after the new connection authenticates", async () => {
  const { node, log } = fixture();
  await node.onFrame(auth);
  const report = { taskId: id(3), state: "running" } as const;
  const query = { name: "task.control.query", requestId: id(2) } as const;
  const expected = [
    { type: "task.report", body: report, ack: 0 },
    { type: "event", body: query, ack: 0 },
  ];

  assert.deepEqual(decode([...node.reportTask(report), ...node.sendTaskControl(query)]), expected);
  node.connectionClosed();
  assert.deepEqual(node.reportTask(report), []);
  assert.deepEqual(node.sendTaskControl(query), []);
  assert.equal(node.ack, 0);
  await node.onFrame(auth);
  assert.deepEqual(decode([...node.reportTask(report), ...node.sendTaskControl(query)]), expected);
  assert.deepEqual(log, []);
});

test("a legacy task-control rejection records its text and keeps the frame lane usable", async () => {
  const first = execute(id(1));
  const next = execute(id(5));
  const accepted: TaskControlExecuteBody[] = [];
  const { node, log } = fixture({
    taskControlExecute: body => {
      // The legacy adapter rejects with text instead of an Error.
      if (body.operationId === first.operationId) return Promise.reject("synthetic task status unavailable");
      accepted.push(body);
      return Promise.resolve();
    },
  });
  await node.onFrame(auth);

  assert.deepEqual(await node.onFrame(frame("event", first)), []);
  assert.deepEqual(accepted, []);
  assert.deepEqual(await node.onFrame(frame("event", next)), []);
  assert.deepEqual(accepted, [next]);
  assert.deepEqual(log, [`kherep-node: could not execute task control ${first.operationId}: synthetic task status unavailable`]);
});

test("a failed task-control receipt callback does not swallow the next receipt", async () => {
  const receipt: TaskControlResultReceiptBody = { name: "task.control.result.receipt", operationId: id(1), storedState: "succeeded" };
  let attempts = 0;
  const stored: TaskControlResultReceiptBody[] = [];
  const { node, log } = fixture({
    taskControlResultReceipt: body => {
      // Model the text value carried by a synchronous legacy storage adapter.
      if (++attempts === 1) throw "synthetic receipt store unavailable";
      stored.push(body);
    },
  });
  await node.onFrame(auth);

  const raw = frame("event", receipt);
  assert.deepEqual(await node.onFrame(raw), []);
  assert.deepEqual(stored, []);
  assert.deepEqual(await node.onFrame(raw), []);
  assert.deepEqual(stored, [receipt]);
  assert.equal(attempts, 2);
  assert.deepEqual(log, [`kherep-node: could not record ${receipt.operationId}: synthetic receipt store unavailable`]);
});

test("a failed command sends a negative result once and acknowledges its resend", async () => {
  const reason = "synthetic node status unavailable";
  let calls = 0;
  const { node, log } = fixture({
    handlers: {
      "node.status": () => {
        calls++;
        return Promise.reject(reason);
      },
      "runtime.list": async () => [],
      "session.list": async () => [],
    },
  });
  await node.onFrame(auth);

  const commandId = id(6);
  const cmd = frame("command", { commandId, command: "node.status" }, 1);
  const ack = { type: "command.ack", body: { commandId }, ack: 1 };
  assert.deepEqual(decode(await node.onFrame(cmd)), [
    ack,
    { type: "command.result", body: { commandId, ok: false, error: reason }, ack: 1 },
  ]);
  assert.equal(node.ack, 1);
  assert.deepEqual(decode(await node.onFrame(cmd)), [ack]);
  assert.equal(calls, 1);
  assert.deepEqual(log, [`kherep-node: command "node.status" ${commandId} failed: ${reason}`]);
});
