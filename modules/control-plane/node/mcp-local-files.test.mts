import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { McpIntentRegistration } from "../protocol-mcp.mts";
import { nodePaths, type NodePaths } from "./config.mts";
import { storeMessage } from "./inbox.mts";
import {
  consumeMcpIntentReceipt, disableMcp, enqueueMcpIntent, hasMcpCredential, readMcpInbox, readMcpIntentReceipt,
  recordMcpCredential, recordMcpIntentReceipt,
} from "./mcp-local.mts";

// The local MCP credential, intent and receipt files and their failure paths.

const SESSION = "11111111-1111-4111-8111-111111111111";
const RETENTION_MS = 10 * 60_000;

function fixture(t: test.TestContext): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-mcp-files-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return nodePaths(root);
}

const intent = (): McpIntentRegistration => ({ requestId: crypto.randomUUID(), runtime: "claude-code", sessionId: SESSION,
  callId: "synthetic-call", tool: "sessions", argumentsDigest: "A".repeat(43) });

function age(file: string, ms: number): void {
  const at = (Date.now() - ms) / 1000;
  fs.utimesSync(file, at, at);
}

test("a refused credential is not recorded and an unreadable one is absent", (t) => {
  const paths = fixture(t);
  recordMcpCredential(paths, { ok: false } as Parameters<typeof recordMcpCredential>[1]);
  assert.equal(fs.existsSync(paths.mcp), false);
  assert.equal(hasMcpCredential(paths), false);
  fs.mkdirSync(paths.mcp, { recursive: true });
  fs.writeFileSync(paths.mcpCredential, "{not json");
  assert.equal(hasMcpCredential(paths), false);
});

test("disabling MCP removes credential temporaries, intents and receipts", (t) => {
  const paths = fixture(t);
  const inflight = new Set(["synthetic"]);
  disableMcp(paths, inflight);
  assert.equal(inflight.size, 0, "absent directories are already clear");
  fs.mkdirSync(paths.mcpIntents, { recursive: true });
  fs.mkdirSync(paths.mcpReceipts, { recursive: true });
  const prefix = `.${path.basename(paths.mcpCredential)}.`;
  for (const name of [`${prefix}1.tmp`, `${prefix}keep`, "other.tmp"]) fs.writeFileSync(path.join(paths.mcp, name), "");
  fs.writeFileSync(paths.mcpCredential, "{}");
  fs.writeFileSync(path.join(paths.mcpIntents, "a.json"), "{}");
  fs.writeFileSync(path.join(paths.mcpReceipts, "b.json"), "{}");
  fs.writeFileSync(path.join(paths.mcpReceipts, "keep.txt"), "");
  disableMcp(paths, inflight);
  assert.deepEqual(fs.readdirSync(paths.mcp).sort(), [`${prefix}keep`, "intents", "other.tmp", "receipts"].sort());
  assert.deepEqual(fs.readdirSync(paths.mcpIntents), []);
  assert.deepEqual(fs.readdirSync(paths.mcpReceipts), ["keep.txt"]);
});

test("a failing clear still runs the others, empties in-flight and throws the first failure", (t) => {
  const paths = fixture(t);
  fs.mkdirSync(paths.mcpReceipts, { recursive: true });
  fs.writeFileSync(paths.mcpIntents, "not a directory");
  fs.writeFileSync(path.join(paths.mcpReceipts, "b.json"), "{}");
  const inflight = new Set(["synthetic"]);
  assert.throws(() => disableMcp(paths, inflight));
  assert.equal(inflight.size, 0);
  assert.deepEqual(fs.readdirSync(paths.mcpReceipts), [], "the receipts are cleared after the failing intents");
});

test("an unreadable MCP directory fails the credential clear", (t) => {
  const paths = fixture(t);
  fs.mkdirSync(path.dirname(paths.mcp), { recursive: true });
  fs.writeFileSync(paths.mcp, "not a directory");
  assert.throws(() => disableMcp(paths, new Set()));
});

test("enqueue rejects invalid metadata, prunes old intents and bounds the pending count", (t) => {
  const paths = fixture(t);
  assert.throws(() => enqueueMcpIntent(paths, { requestId: "x" } as unknown as McpIntentRegistration), /invalid MCP intent metadata/);
  fs.mkdirSync(paths.mcpIntents, { recursive: true });
  const stale = path.join(paths.mcpIntents, "stale.json");
  fs.writeFileSync(stale, "{}");
  age(stale, RETENTION_MS + 60_000);
  const body = intent();
  enqueueMcpIntent(paths, body);
  assert.equal(fs.existsSync(stale), false);
  assert.ok(fs.existsSync(path.join(paths.mcpIntents, `${body.requestId}.json`)));
  for (let n = 0; n < 127; n++) fs.writeFileSync(path.join(paths.mcpIntents, `pending-${n}.json`), "{}");
  assert.throws(() => enqueueMcpIntent(paths, intent()), /too many pending MCP intents/);
});

test("receipts prune old files, ignore invalid bodies and keep only canonical Worker categories", (t) => {
  const paths = fixture(t);
  recordMcpIntentReceipt(paths, new Set(), { requestId: "x", ok: true } as Parameters<typeof recordMcpIntentReceipt>[2]);
  assert.equal(fs.existsSync(paths.mcpReceipts), false, "an invalid receipt writes nothing");
  fs.mkdirSync(paths.mcpReceipts, { recursive: true });
  const old = path.join(paths.mcpReceipts, "old.json");
  fs.writeFileSync(old, "{}");
  age(old, RETENTION_MS + 60_000);
  const canonical = crypto.randomUUID(), extra = crypto.randomUUID(), unknown = crypto.randomUUID();
  const inflight = new Set([canonical]);
  recordMcpIntentReceipt(paths, inflight, { requestId: canonical, ok: false, error: "too many unexpired MCP intents" });
  recordMcpIntentReceipt(paths, inflight, { requestId: extra, ok: false, error: "too many unexpired MCP intents",
    diagnosticVersion: 1 } as Parameters<typeof recordMcpIntentReceipt>[2]);
  recordMcpIntentReceipt(paths, inflight, { requestId: unknown, ok: false, error: "synthetic unknown error" });
  assert.equal(fs.existsSync(old), false);
  assert.equal(inflight.size, 0);
  assert.equal(readMcpIntentReceipt(paths, canonical)?.rejectionCategory, "worker_capacity");
  assert.deepEqual(readMcpIntentReceipt(paths, extra), { requestId: extra, ok: false, error: "MCP intent rejected" });
  assert.equal(readMcpIntentReceipt(paths, unknown)?.rejectionCategory, undefined);
});

test("a receipt whose intent path cannot be unlinked fails", (t) => {
  const paths = fixture(t);
  const requestId = crypto.randomUUID();
  fs.mkdirSync(path.join(paths.mcpIntents, `${requestId}.json`), { recursive: true });
  assert.throws(() => recordMcpIntentReceipt(paths, new Set(), { requestId, ok: true, expiresAt: Date.now(), version: 1 }));
});

test("reading a receipt validates the stored shape and consuming removes it", (t) => {
  const paths = fixture(t);
  fs.mkdirSync(paths.mcpReceipts, { recursive: true });
  const id = crypto.randomUUID();
  const file = path.join(paths.mcpReceipts, `${id}.json`);
  assert.equal(consumeMcpIntentReceipt(paths, id), null);
  fs.writeFileSync(file, JSON.stringify({ requestId: id }));
  assert.equal(readMcpIntentReceipt(paths, id), null, "an invalid body");
  const forged = { requestId: id, ok: false, error: "MCP intent rejected", diagnosticVersion: 1, rejectionCategory: "forged" };
  fs.writeFileSync(file, JSON.stringify(forged));
  assert.deepEqual(readMcpIntentReceipt(paths, id), { requestId: id, ok: false, error: "MCP intent rejected" });
  const ok = { requestId: id, ok: true, expiresAt: 1, version: 1 };
  fs.writeFileSync(file, JSON.stringify(ok));
  assert.deepEqual(consumeMcpIntentReceipt(paths, id), ok);
  assert.equal(fs.existsSync(file), false);
  fs.mkdirSync(file);
  assert.throws(() => readMcpIntentReceipt(paths, id), "an unreadable receipt is no absent receipt");
});

test("the MCP inbox view keeps the reply reference of a message", (t) => {
  const paths = fixture(t);
  const id = crypto.randomUUID(), parent = crypto.randomUUID();
  storeMessage(paths.inbox, { messageId: id, from: { nodeId: crypto.randomUUID(), session: "peer" }, toSession: SESSION,
    text: "synthetic", createdAt: new Date(0).toISOString(), inReplyTo: parent }, 0, 2);
  const [item] = readMcpInbox(paths, SESSION, 5, undefined, "claude-code");
  assert.equal(item?.inReplyTo, parent);
  assert.equal(item?.depth, 2);
});
