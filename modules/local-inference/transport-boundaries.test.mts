import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http, { type RequestOptions } from "node:http";
import https from "node:https";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import type { BackendSpec } from "./lib/config.mts";
import { ensureBackend, requestJson, sshJson } from "./lib/transport.mts";

test("HTTP transport sends the serialized byte length and collects streamed JSON over HTTPS", async (t) => {
  const endpoint = "https://127.0.0.1:1234/v1/chat/completions";
  const body = { prompt: "été" };
  const data = JSON.stringify(body);
  const writes: string[] = [];
  let ended = false;
  t.mock.method(https, "request", (url: URL, options: RequestOptions, callback: (response: PassThrough) => void) => {
    assert.equal(url.href, endpoint);
    assert.deepEqual(options, {
      method: "POST", timeout: 25,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
    });
    const response = Object.assign(new PassThrough(), { statusCode: 201 });
    callback(response);
    return Object.assign(new EventEmitter(), {
      write: (chunk: string) => writes.push(chunk),
      end: () => {
        ended = true;
        response.write('{"ok":');
        response.end("true}");
      },
    });
  });
  assert.deepEqual(await requestJson(endpoint, "POST", body, 25), { ok: true });
  assert.deepEqual(writes, [data]);
  assert.equal(ended, true);
});

test("HTTP request failures distinguish status, malformed JSON, timeout and socket error", async (t) => {
  const closed = new Error("synthetic socket closed");
  const cases = [
    { status: 503, body: "{}", error: /HTTP 503/ },
    { status: undefined, body: "{}", error: /HTTP 0/ },
    { status: 200, body: "{", error: /invalid JSON/ },
    { event: "timeout", error: /endpoint timeout/ },
    { event: "error", error: closed },
  ];
  let current = cases[0];
  let destroyed = 0;
  t.mock.method(http, "request", (_url: URL, options: RequestOptions, callback: (response: PassThrough) => void) => {
    assert.deepEqual(options, { method: "GET", timeout: 120_000, headers: {} });
    const request = new EventEmitter();
    return Object.assign(request, {
      destroy: (error: Error) => { destroyed++; request.emit("error", error); },
      end: () => {
        if (current.event) {
          request.emit(current.event, closed);
          return;
        }
        const response = Object.assign(new PassThrough(), { statusCode: current.status });
        callback(response);
        response.end(current.body);
      },
    });
  });
  for (const item of cases) {
    current = item;
    await assert.rejects(requestJson("http://127.0.0.1:1234/v1/models"),
      (error: Error) => item.error instanceof RegExp ? item.error.test(error.message) : error === item.error);
  }
  assert.equal(destroyed, 1);
});

const ssh: BackendSpec = {
  engine: "LM Studio", transport: "ssh", sshHost: "synthetic.invalid", endpoint: "http://127.0.0.1:1234/v1",
};

test("SSH JSON sends the request body over stdin and validates status before parsing", () => {
  assert.deepEqual(sshJson(ssh, "/chat/completions", "POST", { prompt: "synthetic" }, 200, (exe, args, options) => {
    assert.equal(exe, "ssh");
    assert.ok(args.includes("StrictHostKeyChecking=yes"));
    assert.equal(args.at(-2), ssh.sshHost);
    assert.equal(args.at(-1), 'curl -fsS --max-time 120 -H "Content-Type: application/json" --data-binary @- http://127.0.0.1:1234/v1/chat/completions');
    assert.equal(options.input, '{"prompt":"synthetic"}');
    assert.equal(options.timeout, 200);
    return { status: 0, stdout: '{"ok":true}' };
  }), { ok: true });
  assert.throws(() => sshJson(ssh, "/models", "GET", undefined, 200, () => ({ status: null, stdout: "{}" })), /SSH transport failed/);
  assert.throws(() => sshJson(ssh, "/models", "GET", undefined, 200, () => ({ status: 0, stdout: "{" })), /SSH transport returned invalid JSON/);
});

test("SSH readiness falls back to the cold start and polls again after the configured delay", async () => {
  const calls: string[] = [];
  let probes = 0;
  const backend = await ensureBackend({
    ...ssh, start: ["synthetic-start"], coldLaunch: ["synthetic-launch", "test profile"],
    readyAttempts: 2, readyDelayMs: 10,
  }, "/synthetic", {
    spawnSync: (exe, args) => {
      assert.equal(exe, "ssh");
      const command = args.at(-1) ?? "";
      calls.push(command);
      if (command.startsWith("curl")) {
        probes++;
        return { status: probes === 3 ? 0 : 1, stdout: '{"data":[{"id":"model"}]}' };
      }
      return { status: command === "synthetic-start" ? 1 : 0 };
    },
    spawn: () => assert.fail("SSH transport does not start a local keepalive"),
    requestJson: async () => assert.fail("SSH transport does not open a direct HTTP connection"),
    sleep: async (ms) => { calls.push(`sleep ${ms}`); },
  });
  assert.deepEqual(backend.models, { data: [{ id: "model" }] });
  const probe = "curl -fsS --max-time 10 http://127.0.0.1:1234/v1/models";
  assert.deepEqual(calls, [probe, "synthetic-start", "synthetic-launch 'test profile'", probe, "sleep 10", probe]);
  backend.close();
});
