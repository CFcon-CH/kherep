import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { CodexTransportError } from "./confluence-codex-http.mts";
import { probeCodexTransport, runCodexTransportCli } from "./confluence-codex-cli.mts";
import { inferCodexResponses, LUNA_MODEL, codexResponsesRequest, TERRA_MODEL, type CodexTransportModel } from "./confluence-codex-responses.mts";
import { binding, body, completed, message, query, setup, sse, stream } from "./codex-responses.fixture.mts";

const modelHeader = (model: string) => sse({ type: "response.metadata", headers: { "openai-model": model } });
const ranked = message('{"ranked":[1]}');

test("the default Darwin model route ranks through Terra after space validation", async () => {
  const f = setup(() => stream(completed([ranked])));
  const answer = await binding(query, 3, { ...f.deps, platform: "darwin" });
  assert.equal(answer.error, undefined);
  assert.deepEqual(answer.items?.map(item => item.id), ["2"]);
  assert.equal(f.authorized(), 1);
  assert.equal(f.calls.length, 2);
  assert.equal(JSON.parse(String(f.calls[1].init.body)).model, TERRA_MODEL);
});

test("Darwin storage errors end model ranking without fallback", async () => {
  const f = setup(() => assert.fail("POST ran"));
  const codexTransport = { ...f.deps.codexTransport, accessToken: async () => {
    throw new CodexTransportError("Codex authorization: protected macOS storage is unavailable");
  } };
  const answer = await binding(query, 3, { ...f.deps, codexTransport, platform: "darwin" });
  assert.match(answer.error ?? "", /protected macOS storage is unavailable/);
  assert.equal(f.calls.length, 0);
});

test("Codex verifies Terra in the account catalog without substituting Luna", async () => {
  const f = setup(() => assert.fail("POST ran"), () => Response.json({ models: [{ slug: LUNA_MODEL, visibility: "list" }] }));
  const answer = await binding(query, 3, f.deps);
  assert.match(answer.error ?? "", /Codex catalog: model is unavailable/);
  assert.equal(f.calls.length, 1);
});

test("the direct transport refuses unsupported models and extra request fields before protected or network access", async () => {
  const unknownModel = "PRIVATE-MARKER" as CodexTransportModel;
  const f = setup(() => assert.fail("POST ran"));
  assert.throws(() => codexResponsesRequest("synthetic", undefined, unknownModel), /unsupported model/);
  await assert.rejects(inferCodexResponses(JSON.stringify({ ...body, model: unknownModel }), f.deps.codexTransport), /unsupported model/);
  await assert.rejects(inferCodexResponses(JSON.stringify(body).replace('{"model":', '{"model":"gpt-6-luna","model":'), f.deps.codexTransport), /invalid request/);
  for (const extra of [{ tools: [] }, { store: true }, { previous_response_id: "PRIVATE-MARKER" }]) {
    await assert.rejects(inferCodexResponses(JSON.stringify({ ...body, ...extra }), f.deps.codexTransport), /invalid request/);
  }
  assert.equal(f.calls.length + f.authorized(), 0);
});

test("the Terra route rejects Luna in metadata, lifecycle events and the terminal response", async () => {
  for (const [payload, error] of [
    [completed([ranked], LUNA_MODEL), /unexpected response model/],
    [modelHeader(LUNA_MODEL) + completed([ranked]), /unsupported output event/],
    [sse({ type: "response.created", response: { model: LUNA_MODEL } }) + completed([ranked]), /unexpected response model/],
  ] as const) {
    const f = setup(() => stream(payload));
    const answer = await binding(query, 3, f.deps);
    assert.match(answer.error ?? "", error);
    assert.deepEqual([answer.titles, answer.items], [[], []]);
    assert.equal(f.calls.length, 2);
  }
});

test("the direct transport validates any HTTP model header against the request model", async () => {
  for (const echoed of [TERRA_MODEL, "PRIVATE-MARKER"]) {
    const f = setup(() => new Response(completed([message("OK-1020")]), {
      headers: { "content-type": "text/event-stream", "openai-model": echoed },
    }));
    const answer = probeCodexTransport(f.deps.codexTransport, Date.now, TERRA_MODEL);
    if (echoed === TERRA_MODEL) assert.equal((await answer).status, "pass");
    else await assert.rejects(answer, { message: "Codex inference: unexpected response model" });
    assert.equal(f.calls.length, 2);
  }
});

test("the source CLI advertises only allowlisted probe models and rejects arbitrary arguments offline", () => {
  const entry = path.join(import.meta.dirname, "confluence-codex-cli.mts");
  const help = spawnSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /probe \[--model gpt-6-luna\|gpt-6\.1-terra\]/);
  for (const args of [["probe", "--model", "PRIVATE-MARKER"], ["probe", "--model", TERRA_MODEL, "PRIVATE-MARKER"],
    ["consent", "--model", TERRA_MODEL]]) {
    const denied = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8" });
    assert.equal(denied.status, 2, denied.stderr);
    assert.doesNotMatch(denied.stdout + denied.stderr, /PRIVATE-MARKER/);
  }
});

test("the native CLI uses Terra by default and accepts the explicit Luna diagnostic", { skip: !["win32", "darwin"].includes(process.platform) }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  for (const [args, expected] of [[["probe"], TERRA_MODEL], [["probe", "--model", LUNA_MODEL], LUNA_MODEL]] as const) {
    const f = setup(() => stream(completed([message("OK-1020")], expected)),
      () => Response.json({ models: [{ slug: expected, visibility: "list" }] }));
    const code = await runCodexTransportCli([...args], (_transport, _now, model) => probeCodexTransport(f.deps.codexTransport, () => 0, model));
    assert.equal(code, 0);
    assert.equal(JSON.parse(log.mock.calls.at(-1)!.arguments[0]).model, expected);
    assert.equal(f.calls.length, 2);
  }
});
