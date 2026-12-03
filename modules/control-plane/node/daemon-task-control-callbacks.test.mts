import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { TaskControlExecuteBody, TaskControlResultBody } from "../protocol-task-control.mts";
import { NodeClient } from "./client.mts";
import { nodePaths, type NodeConfig } from "./config.mts";
import { startDaemon } from "./daemon.mts";
import { generateIdentity, writePrivateKey } from "./identity.mts";
import type { ProbeResult } from "./runtime-probe.mts";
import {
  beginOperation, completeOperation, pendingResults, queueControlRequest, readControlRequest,
} from "./task-control-store.mts";

// The task-control callbacks the daemon hands its client persist each Worker
// answer in the node's task-control journal.

const NODE = "00000000-0000-4000-8000-0000000000aa";
const OWNER = "00000000-0000-4000-8000-0000000000bb";
const TASK = "3f2a1b0c-0000-4000-8000-0000000000c1";
const REQUEST = "10000000-0000-4000-8000-0000000000c1";
const OPERATION = "20000000-0000-4000-8000-0000000000c1";
type Callbacks = {
  taskControlRegistrationReceipt(body: unknown): void; taskControlResultReceipt(body: unknown): void; taskControlQueryResult(body: unknown): void;
};

async function start(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-daemon-task-control-"));
  const paths = nodePaths(root);
  fs.mkdirSync(paths.dir, { recursive: true });
  const identity = generateIdentity();
  writePrivateKey(paths.privateKey, identity);
  fs.writeFileSync(paths.policy, JSON.stringify({ version: 1, allowedCommands: [] }));
  const config: NodeConfig = { version: 1, controlUrl: "https://control.example.invalid", nodeId: NODE, name: "synthetic-node",
    publicKey: identity.publicKey, privateKeyFile: paths.privateKey, policyFile: paths.policy, enrolledAt: new Date(0).toISOString() };
  const original = { socket: globalThis.WebSocket, interval: globalThis.setInterval, clear: globalThis.clearInterval,
    refresh: NodeClient.prototype.refreshPolicy };
  const listeners = new Map<string, (event: unknown) => void>();
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: class {
    static OPEN = 1;
    readyState = 1;
    addEventListener(name: string, callback: (event: unknown) => void) { listeners.set(name, callback); }
    send() {}
    close() { this.readyState = 3; }
  } });
  globalThis.setInterval = (() => ({})) as unknown as typeof setInterval;
  globalThis.clearInterval = (() => {}) as typeof clearInterval;
  let captured: NodeClient | undefined;
  NodeClient.prototype.refreshPolicy = async function (this: NodeClient) { captured = this; return []; };
  const handle = startDaemon(config, paths, () => {}, async () => [], () => new Promise<ProbeResult>(() => {}));
  t.after(() => {
    handle.stop();
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: original.socket });
    globalThis.setInterval = original.interval;
    globalThis.clearInterval = original.clear;
    NodeClient.prototype.refreshPolicy = original.refresh;
    fs.rmSync(root, { recursive: true, force: true });
  });
  listeners.get("open")?.({});
  listeners.get("message")?.({ data: "{}" }); // any frame refreshes the client's policy on the frame lane
  for (let i = 0; i < 500 && !captured; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(captured, "the daemon's client refreshes its policy for a frame");
  return { paths, callbacks: (captured as unknown as { options: Callbacks }).options };
}

test("Worker task-control answers reach the node journal through the daemon callbacks", async (t) => {
  const { paths, callbacks } = await start(t);
  queueControlRequest(paths, { name: "task.control.submit", requestId: REQUEST, action: "status", taskId: TASK });
  const answer = { name: "task.control.query.result", requestId: REQUEST, operationId: OPERATION, state: "pending", taskId: TASK,
    targetNodeId: NODE, action: "status", freshness: "unavailable" };
  callbacks.taskControlQueryResult(answer);
  assert.deepEqual(readControlRequest(paths, REQUEST)?.result, answer);

  const execute: TaskControlExecuteBody = { name: "task.control.execute", operationId: OPERATION, requestId: REQUEST, taskId: TASK,
    action: "status", ownerNodeId: OWNER, targetNodeId: NODE, runtime: "codex",
    origin: { kind: "source-request", sourceRequestId: "30000000-0000-4000-8000-0000000000c1" }, grantVersion: 1 };
  const result: TaskControlResultBody = { name: "task.control.result", operationId: OPERATION, taskId: TASK, state: "succeeded",
    runtime: "codex", taskState: "running", processState: "running", observedAt: new Date(0).toISOString(), freshness: "fresh",
    stopSupported: true, stopConfirmed: false };
  beginOperation(paths, execute);
  completeOperation(paths, OPERATION, result);
  assert.equal(pendingResults(paths).length, 1);
  callbacks.taskControlResultReceipt({ name: "task.control.result.receipt", operationId: OPERATION });
  assert.deepEqual(pendingResults(paths), []);

  assert.doesNotThrow(() => callbacks.taskControlRegistrationReceipt({ name: "task.control.registration.receipt",
    registrationId: "50000000-0000-4000-8000-0000000000c1", ok: false, error: "registration_stale" }));
});

test("a Claude slot gesture is recorded once, only while it is current and unchanged", async (t) => {
  const { callbacks } = await start(t);
  const record = (request: unknown): boolean => (callbacks as unknown as { recordClaudeHook(request: unknown): boolean }).recordClaudeHook(request);
  const now = Date.now();
  const gesture = { slot: "claude-mac", sessionId: "60000000-0000-4000-8000-0000000000c1", promptId: "70000000-0000-4000-8000-0000000000c1",
    requestId: "80000000-0000-4000-8000-0000000000c1", observedAt: now - 1_000, expiresAt: now + 20_000 };
  assert.equal(record({ ...gesture, extra: true }), false, "malformed");
  assert.equal(record({ ...gesture, observedAt: now + 5_000, expiresAt: now + 25_000 }), false, "observed in the future");
  assert.equal(record({ ...gesture, observedAt: now - 20_000, expiresAt: now - 1 }), false, "expired");
  assert.equal(record(gesture), true);
  assert.equal(record(gesture), true, "the same gesture again");
  assert.equal(record({ ...gesture, slot: "claude-windows" }), false, "the same prompt with another slot");
  const later = { ...gesture, promptId: "70000000-0000-4000-8000-0000000000c2", observedAt: gesture.observedAt - 500 };
  assert.equal(record(later), true, "an older gesture of the same session is kept without replacing the newer one");
});
