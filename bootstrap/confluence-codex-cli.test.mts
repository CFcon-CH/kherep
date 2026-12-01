import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loopbackCallback, probeCodexTransport, runCodexTransportCli } from "../modules/atl-jira-brokers/confluence-codex-cli.mts";
import { CodexTransportError } from "../modules/atl-jira-brokers/confluence-codex-http.mts";
import { completed, message, setup, stream } from "../modules/atl-jira-brokers/codex-responses.fixture.mts";

const browserUrl = (redirect: string) => {
  const url = new URL("https://example.invalid/authorize?state=synthetic-state");
  url.searchParams.set("redirect_uri", redirect);
  return url.href;
};

test("the Codex browser callback releases only a bounded local request with matching state", async () => {
  const controller = new AbortController();
  let verified: Promise<void> | undefined;
  const callback = loopbackCallback(async target => {
    const url = new URL(new URL(target).searchParams.get("redirect_uri")!);
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.pathname, "/auth/callback");
    const send = (query: string, options?: RequestInit) => fetch(new URL(query, url), { ...options, signal: controller.signal });
    for (const [suffix, options] of [
      ["/wrong?state=synthetic-state", {}],
      ["?state=synthetic-state", { method: "POST" }],
    ] as const) {
      const response = await send(suffix, options);
      assert.equal(response.status, 404);
      await response.text();
    }
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
      const target = new URL("?state=synthetic-state", url);
      const req = request(target, { headers: { host: "example.invalid" }, signal: controller.signal }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      req.once("error", reject).end();
    });
    assert.equal(wrongHost, 404);
    for (const suffix of ["?state=wrong", "?state=synthetic-state&state=synthetic-state"]) {
      const response = await send(suffix);
      assert.equal(response.status, 400);
      assert.equal(response.headers.get("cache-control"), "no-store");
      await response.text();
    }
    verified = send("?state=synthetic-state&code=synthetic-code").then(async response => {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      assert.equal(response.headers.get("content-security-policy"), "default-src 'none'");
      assert.doesNotMatch(await response.text(), /synthetic-code/);
    });
    await verified;
  });
  const timeout = setTimeout(() => controller.abort(new Error("synthetic callback timed out")), 10_000);
  try {
    const answer = await callback(browserUrl, controller.signal);
    assert.equal(answer.params.get("code"), "synthetic-code");
    assert.ok(verified);
    await verified;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
});

test("the Codex browser callback rejects missing state, opener failure and cancellation", async () => {
  const active = new AbortController().signal;
  await assert.rejects(loopbackCallback(async () => assert.fail("missing state opened browser"))(
    redirect => "https://example.invalid/?redirect_uri=" + encodeURIComponent(redirect), active,
  ), /loopback callback unavailable/);
  const failure = new Error("synthetic browser refusal");
  await assert.rejects(loopbackCallback(async () => { throw failure; })(browserUrl, active), error => error === failure);
  const controller = new AbortController();
  await assert.rejects(loopbackCallback(async () => controller.abort(failure))(browserUrl, controller.signal), error => error === failure);
  await assert.rejects(loopbackCallback(async () => assert.fail("aborted request opened browser"))(
    browserUrl, controller.signal,
  ), error => error === failure);
});

test("the consent CLI refuses headless use before accessing any account", () => {
  const entry = new URL("../modules/atl-jira-brokers/confluence-codex-cli.mts", import.meta.url);
  const result = spawnSync(process.execPath,
    ["--disable-warning=ExperimentalWarning", fileURLToPath(entry), "consent"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, process.platform === "win32" || process.platform === "darwin"
    ? /^Codex authorization: consent requires an interactive terminal/
    : /^Codex authorization: no supported ChatGPT credential store/);
});

test("the probe CLI preserves unsuccessful status and masks untrusted errors", {
  skip: process.platform !== "win32" && process.platform !== "darwin",
}, async t => {
  const fixture = setup(() => stream(completed([message("synthetic wrong sentinel")])));
  const log = t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  assert.equal(await runCodexTransportCli(["probe"], (_transport, now, model) =>
    probeCodexTransport(fixture.deps.codexTransport, now, model)), 1);
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).status, "unexpected-sentinel");
  assert.equal(await runCodexTransportCli(["probe"], async () => {
    throw new Error("synthetic private detail");
  }), 1);
  assert.deepEqual(error.mock.calls.map(call => call.arguments), [["Codex model command failed"]]);
  assert.equal(await runCodexTransportCli(["probe"], async () => {
    throw new CodexTransportError("Codex inference: refusal");
  }), 1);
  assert.deepEqual(error.mock.calls.at(-1)?.arguments, ["Codex inference: refusal"]);
});
