import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { withoutTypeStrippingWarning } from "../../../codex/lib/node-warning-fixture.mts";
import { nodePaths, writeConfig } from "./config.mts";
import { fakePowerShell } from "./mcp-credential-fixture.mts";
import { recordMcpCredential } from "./mcp-local.mts";
import { forwardMcpLine, type BridgeOptions } from "./mcp-stdio-bridge.mts";

const headers = { "content-type": "application/json" };
const rpc = (id: string) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" });
const responseInvalid = {
  name: "McpBridgeError",
  code: "remote_mcp_response_invalid",
  message: "remote_mcp_response_invalid",
};

function rootFixture(t: test.TestContext): string {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, "kherep-bridge-failure-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function transportFixture(t: test.TestContext) {
  const root = rootFixture(t);
  const paths = nodePaths(root);
  fs.mkdirSync(paths.dir, { recursive: true });
  writeConfig(paths.config, {
    version: 1, controlUrl: "https://control.example.invalid/",
    nodeId: "10000000-0000-4000-8000-000000000001", name: "fixture",
    publicKey: "synthetic", privateKeyFile: path.join(root, "unused"),
    policyFile: paths.policy, enrolledAt: new Date(0).toISOString(),
  });
  fs.writeFileSync(paths.policy, '{"version":1,"allowedCommands":[],"remoteMcp":{"enabled":true}}');
  const credential = { spawn: fakePowerShell().spawn };
  recordMcpCredential(paths, {
    requestId: "20000000-0000-4000-8000-000000000001", ok: true,
    token: "synthetic-fixture-" + "x".repeat(40), version: 1,
  }, credential);
  const forward = (line: string, fetch: NonNullable<BridgeOptions["fetch"]>) =>
    forwardMcpLine(line, root, { fetch, credential });
  return forward;
}

test("stdio preserves the request ID when the saved node config is unreadable", t => {
  const root = rootFixture(t);
  const { config } = nodePaths(root);
  // A directory at the config path is present but cannot be read as a file.
  fs.mkdirSync(config, { recursive: true });
  const requestId = "unreadable-config";
  const run = spawnSync(process.execPath, [
    path.join(import.meta.dirname, "mcp-stdio-bridge.mts"), "--config-root", root,
  ], {
    cwd: root, encoding: "utf8", input: rpc(requestId) + "\n", timeout: 10_000,
    env: {
      HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
      NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
    },
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0);
  assert.equal(withoutTypeStrippingWarning(run.stderr.replaceAll("\r\n", "\n"), 1), "");
  assert.deepEqual(JSON.parse(run.stdout), {
    jsonrpc: "2.0", id: requestId, error: { code: -32000, message: "remote_mcp_config_invalid" },
  });
  assert.equal(fs.statSync(config).isDirectory(), true);
});

test("a JSON success with no body is invalid and the next request still works", async t => {
  const forward = transportFixture(t);
  const empty = new Response(null, { status: 200, headers });
  assert.equal(empty.body, null);
  const valid = { jsonrpc: "2.0", id: "after-empty", result: { tools: [] } };
  const requests: string[] = [];
  const fetch = async (_: string | URL | Request, init?: RequestInit): Promise<Response> => {
    assert.ok(typeof init?.body === "string");
    requests.push(init.body);
    return requests.length === 1 ? empty : new Response(JSON.stringify(valid), { status: 200, headers });
  };

  const first = rpc("empty-body");
  const next = rpc("after-empty");
  await assert.rejects(forward(first, fetch), responseInvalid);
  assert.deepEqual(await forward(next, fetch), [JSON.stringify(valid)]);
  assert.deepEqual(requests, [first, next]);
});

test("a clean SSE EOF after a keepalive returns a response error", async t => {
  const forward = transportFixture(t);
  const sse = new Response(": keepalive\r\n\r\n", {
    status: 200, headers: { "content-type": "text/event-stream" },
  });
  await assert.rejects(forward(rpc("keepalive-only"), async () => sse), responseInvalid);
});

test("a body stream error after successful headers is a response error before timeout", async t => {
  const forward = transportFixture(t);
  let signal: AbortSignal | null | undefined;
  let pulls = 0;
  let abortedAtRead: boolean | undefined;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      abortedAtRead = signal?.aborted;
      controller.error(new Error("synthetic body stream failure"));
    },
  }, { highWaterMark: 0 });

  await assert.rejects(forward(rpc("stream-error"), async (_, init) => {
    signal = init?.signal;
    return new Response(body, { status: 200, headers });
  }), responseInvalid);
  assert.equal(pulls, 1);
  assert.equal(abortedAtRead, false);
  assert.equal(signal?.aborted, false);
});
