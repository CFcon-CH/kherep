import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http, { type RequestOptions } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";

import type { LocalInferenceConfig } from "./lib/config.mts";
import { run, type Runtime } from "./runner.mts";

function setup(t: TestContext, transport: "local" | "ssh", endpoint = "http://localhost:1/v1") {
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-runner-local-only-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, "input.txt");
  writeFileSync(input, "synthetic input");
  const config: LocalInferenceConfig = { schemaVersion: 2,
    backends: { mac: { engine: "synthetic", endpoint, start: ["unused"], coldLaunch: ["unused"], keepAlive: ["unused"], readyAttempts: 0 } },
    profiles: { win: { backends: { mac: { transport, sshHost: "fixture.invalid" } } }, mac: { backends: {} } },
  };
  const activity: string[] = [];
  const runtime: Runtime = {
    config, platform: "win32",
    env: { KHEREP_WORKSPACE: dir, KHEREP_LOCAL_OUTPUT_ROOT: dir, KHEREP_LOCAL_ALLOW_ENDPOINT_OVERRIDE: "1" },
    spawn: () => { activity.push("spawn"); throw Error("unexpected process"); },
    spawnSync: () => { activity.push("spawnSync"); return { status: 1 }; },
  };
  const args = ["--backend", "mac", "--task", "synthetic task", "--input-file", input, "--private"];
  return { runtime, activity, args };
}

test("local-only inference refuses SSH before reaching any transport", async t => {
  const { runtime, activity, args } = setup(t, "ssh");
  runtime.requestJson = async () => { activity.push("request"); return {}; };
  args[args.indexOf("--input-file") + 1] += ".missing";
  await assert.rejects(run([...args, "--local-only"], runtime), /requires a local transport/);
  assert.deepEqual(activity, []);
});

test("local-only inference cannot override its selected endpoint", async t => {
  const { runtime, activity, args } = setup(t, "local");
  runtime.requestJson = async () => { activity.push("request"); return {}; };
  await assert.rejects(run([...args, "--endpoint", "http://127.0.0.1:1/other", "--local-only"], runtime), /does not allow an endpoint override/);
  assert.deepEqual(activity, []);
});

for (const status of [200, 302]) {
  test("local-only request uses direct loopback and " + (status === 302 ? "rejects redirects" : "uses the already running server"), async t => {
    const { runtime, activity, args } = setup(t, "local");
    const calls: { host: string; agent: RequestOptions["agent"]; path: string }[] = [];
    t.mock.method(http, "request", (url: URL, options: RequestOptions, cb: (response: PassThrough) => void) => {
      calls.push({ host: url.hostname, agent: options.agent, path: url.pathname });
      const response = Object.assign(new PassThrough(), { statusCode: status, headers: { location: "http://fixture.invalid" } });
      const body = url.pathname.endsWith("/models") ? { data: [{ id: "fixture-model" }] } : { choices: [{ message: { content: "synthetic verdict" } }] };
      const request = Object.assign(new EventEmitter(), { write() {}, end() { cb(response); response.end(JSON.stringify(body)); } });
      return request;
    });
    if (status === 302) await assert.rejects(run([...args, "--local-only"], runtime), /HTTP 302/);
    else {
      const result = await run([...args, "--local-only"], runtime);
      assert.equal(result.private, true);
      assert.equal(result.transport, "local");
    }
    assert.deepEqual(activity, []);
    assert.deepEqual(calls.map(({ host, agent }) => [host, agent]), status === 302
      ? [["127.0.0.1", false]] : [["127.0.0.1", false], ["127.0.0.1", false]]);
    assert.equal(calls[0]?.path, "/v1/models");
  });
}
