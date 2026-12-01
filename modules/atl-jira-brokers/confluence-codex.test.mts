import assert from "node:assert/strict";
import test from "node:test";

import { indexOf } from "./semantic-model.fixture.mts";
import { probeCodexTransport } from "./confluence-codex-cli.mts";
import { binding, body, completed, delta, message, query, setup, sse, stream } from "./codex-responses.fixture.mts";

test("the Codex broker binding sends one scoped direct Responses request and maps only candidate numbers", async () => {
  const f = setup(() => stream(delta("fragmented café") + completed([message('{"ranked":[1]}')])));
  const result = await binding(query, 3, f.deps);
  assert.deepEqual(result, { backend: "model:codex", titles: ["Synthetic violet flower"],
    items: [{ id: "2", title: "Synthetic violet flower", snippet: "Synthetic café." }] });
  assert.deepEqual(f.calls.map(({ url, init }) => [url, init.method ?? "GET", init.redirect]), [
    ["https://api.openai.com/v1/models", "GET", "error"], ["https://api.openai.com/v1/responses", "POST", "error"],
  ]);
  assert.equal(new Headers(f.calls[0].init.headers).get("authorization"), "Bearer synthetic-token");
  assert.deepEqual(JSON.parse(String(f.calls[1].init.body)), body);
  assert.doesNotMatch(String(f.calls[1].init.body), /AGENTS-MARKER|ENV-MARKER/);
  assert.match(f.traces.join(" "), /model=gpt-6.1-terra.*input_tokens=100.*output_tokens=20/);
  assert.doesNotMatch(f.traces.join(" "), /Synthetic|violet|café|synthetic-token/);
});

test("the probe sends the fixed sentinel input once and reports only its safe measurement", async () => {
  const f = setup(() => stream(completed([message("OK-1020")])));
  let elapsed = 10;
  const measurement = await probeCodexTransport(f.deps.codexTransport, () => elapsed++);
  const expected = '{"model":"gpt-6.1-terra","input":[{"role":"user","content":"Reply with exactly OK-1020."}],"store":false,"stream":true}';
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].init.body, expected);
  assert.deepEqual(measurement, {
    status: "pass", model: "gpt-6.1-terra", terminal: "response.completed", request_bytes: Buffer.byteLength(expected),
    tools: 0, input_tokens: 100, output_tokens: 20, wall_ms: 1, content_type: "event-stream", reasoning_parts: 0,
  });
  const whitespace = setup(() => stream(completed([message("OK-1020\n")])));
  assert.equal((await probeCodexTransport(whitespace.deps.codexTransport)).status, "unexpected-sentinel");
});

test("[] is a valid ruling and malformed or unknown candidate numbers are unavailable", async () => {
  for (const answer of ['{"ranked":[]}', '{"ranked":[2]}', '{"ranked":[1],"ranked":[]}', 'Here: {"ranked":[1]}']) {
    const f = setup(() => stream(completed([message(answer)])));
    const result = await binding(query, 3, f.deps);
    assert.deepEqual(result.titles, []);
    if (answer === '{"ranked":[]}') assert.equal(result.error, undefined);
    else assert.match(result.error ?? "", /invalid ranking/);
    assert.equal(f.calls.length, 2);
  }
});

test("Codex validates the entire ranking before trimming a valid result", async () => {
  for (const [answer, expected] of [
    ['{"ranked":[2,1]}', ["3"]], ['{"ranked":[2,2]}', null],
    ['{"ranked":[2,3]}', null], ['{"ranked":[2,"1"]}', null],
  ] as const) {
    const f = setup(() => stream(completed([message(answer)])));
    const result = await binding(query, 1, { ...f.deps, pool: { ...f.deps.pool, pages: indexOf([
      ["2", "Synthetic violet flower"], ["3", "Synthetic violet vase"],
    ]) } });
    if (expected) {
      assert.equal(result.error, undefined);
      assert.deepEqual(result.items?.map(item => item.id), expected);
    } else {
      assert.match(result.error ?? "", /invalid ranking/);
      assert.deepEqual(result.items, []);
    }
  }
});

test("premature, unsafe or rejected responses drop partial output and send no retry", async () => {
  const headers = { "content-type": "text/event-stream" };
  const partial = delta('{"ranked":[1]}');
  for (const [response, error] of [
    [() => stream(partial), /stream ended before completion/],
    [() => new Response(Uint8Array.of(0xc0), { headers }), /malformed stream encoding/],
    [() => new Response(new ReadableStream({ start(controller) { controller.error(new Error("SECRET stream error")); } }),
      { headers }), /stream interrupted/],
    [() => Object.defineProperty(new Response("SECRET"), "redirected", { value: true }), /unexpected redirect/],
    [() => Object.defineProperty(new Response(null), "url", { value: "https://example.invalid/SECRET" }), /unexpected redirect/],
    [() => new Response(null, { status: 400 }), /HTTP 400/],
    [() => stream(partial + sse({ type: "response.failed", response: { error: { message: "SECRET" } } })), /response.failed/],
    [() => stream(partial + sse({ type: "response.incomplete" })), /response.incomplete/],
    [() => stream(partial + completed([{ type: "function_call" }])), /unsupported output/],
    [() => stream(partial + completed([{ ...message(""), content: [{ type: "refusal", refusal: "SECRET" }] }])), /refusal/],
    [() => stream(partial + sse({ type: "response.completed", response: {
      model: "gpt-6.1-terra", status: "completed", error: { message: "SECRET" }, output: [message('{"ranked":[1]}')],
    } })), /invalid completion status/],
    [() => stream(completed([message('{"ranked":[1]}')], "wrong-model")), /unexpected response model/],
    [() => new Response("x".repeat(530_000), { headers: { "content-type": "text/event-stream" } }), /stream size limit/],
    [() => new Response(JSON.stringify({ error: { code: "subscription_sharing_unsupported_capability", message: "SECRET" } }), { status: 400 }), /HTTP 400.*subscription_sharing_unsupported_capability/],
    [() => { throw new Error("SECRET dns error"); }, /network error/],
  ] as const) {
    const f = setup(response);
    const result = await binding(query, 3, f.deps);
    assert.deepEqual([result.titles, result.items], [[], []]);
    assert.match(result.error ?? "", error);
    assert.doesNotMatch(result.error ?? "", /SECRET/);
    assert.equal(f.calls.length, 2);
  }
});

test("catalog rejects an API project shape and a plan without Terra before inference", async () => {
  for (const [listing, reason] of [
    [{ data: [{ id: "gpt-6.1-terra" }] }, /invalid model catalog/],
    [{ models: [{ slug: "another-model", visibility: "list" }] }, /model is unavailable/],
    [{ models: [{ slug: "", visibility: "list" }] }, /invalid model catalog/],
  ] as const) {
    const f = setup(() => assert.fail("POST ran"), () => Response.json(listing));
    assert.match((await binding(query, 3, f.deps)).error ?? "", reason);
    assert.equal(f.calls.length, 1);
  }
});

test("2xx non-stream responses report only safe status, MIME category and body presence", async () => {
  for (const [response, status, category, presence] of [
    [() => Response.json({ message: "SECRET-BODY" }, { status: 201 }), 201, "json", "present"],
    [() => new Response("SECRET-BODY", { headers: { "content-type": "text/html; value=SECRET-HEADER" } }), 200, "html", "present"],
    [() => new Response(null), 200, "missing", "absent"],
    [() => new Response(new Uint8Array([1]), { headers: { "content-type": "" } }), 200, "other", "present"],
    [() => new Response("SECRET-BODY", { headers: { "content-type": "text/secret-header" } }), 200, "other", "present"],
    [() => new Response(null, { status: 204, headers: { "content-type": "text/event-stream" } }), 204, "event-stream", "absent"],
  ] as const) {
    const f = setup(response);
    const result = await binding(query, 3, f.deps);
    assert.equal(result.error, `semantic search did not run: Codex inference: expected an event stream (HTTP ${status}, content-type=${category}, body=${presence})`);
    assert.deepEqual(result.items, []);
    assert.equal(f.calls.length, 2);
  }
});

test("a missing content type permits only a fully validated event stream", async () => {
  const good = setup(() => stream(completed([message("OK-1020")]), false));
  const probe = await probeCodexTransport(good.deps.codexTransport);
  assert.equal(probe.status, "pass");
  assert.equal(probe.content_type, "headerless-event-stream");
  assert.equal(good.calls.length, 2);

  for (const [payload, reason] of [
    ['{"text":"SECRET-BODY"}', /stream ended before completion/],
    ["<html>SECRET-BODY</html>", /stream ended before completion/],
    ["", /stream ended before completion/],
    ["data: SECRET-BODY\n\n", /malformed stream event/],
    [delta('{"ranked":[1]}'), /stream ended before completion/],
    [completed([message('{"ranked":[1]}')], "wrong-model"), /unexpected response model/],
  ] as const) {
    const f = setup(() => stream(payload, false));
    const result = await binding(query, 3, f.deps);
    assert.match(result.error ?? "", reason);
    assert.doesNotMatch(result.error ?? "", /SECRET-BODY/);
    assert.deepEqual(result.items, []);
    assert.equal(f.calls.length, 2);
  }
});

test("unsupported stream events disclose only recognized labels and fixed shape categories", async () => {
  for (const [event, diagnostic] of [
    [{ type: "response.content_part.added", part: { type: "reasoning_text", text: { private: "SECRET-FIELD" } } },
      "event=response.content_part.added, ordinal=2, part_type=reasoning_text, role=absent"],
    [{ type: "response.output_item.done", item: { type: "function_call", role: "SECRET-FIELD", id: "SECRET-ID" } },
      "event=response.output_item.done, ordinal=2, item_type=function_call, role=present"],
    [{ type: "response.output_item.added", item: { type: "SECRET-FIELD" } },
      "event=response.output_item.added, ordinal=2, item_type=other, role=absent"],
    [{ type: "response.compaction.compacting", note: "SECRET-FIELD" }, "event=response.compaction.compacting, ordinal=2"],
    [{ type: "response.SECRET-FIELD" }, "event=response-extension, ordinal=2"],
    [{ type: "SECRET-FIELD" }, "event=unknown, ordinal=2"],
  ] as const) {
    const f = setup(() => stream(delta('{"ranked":[1]}') + sse(event) + completed([message('{"ranked":[1]}')]), false));
    const answer = await binding(query, 3, f.deps);
    assert.equal(answer.error, `semantic search did not run: Codex inference: unsupported output event (${diagnostic})`);
    assert.deepEqual(answer.items, []);
    assert.equal(f.calls.length, 2);
  }
});

test("documented reasoning parts are ignored and cannot replace a completed assistant message", async () => {
  const reasoning = sse({ type: "response.content_part.added", part: { type: "reasoning_text", text: "" } })
    + sse({ type: "response.content_part.done", part: { type: "reasoning_text", text: "SECRET-REASONING" } });
  const good = setup(() => stream(reasoning + completed([message("OK-1020")]), false));
  const measurement = await probeCodexTransport(good.deps.codexTransport);
  assert.equal(measurement.status, "pass");
  assert.equal(measurement.reasoning_parts, 2);
  assert.doesNotMatch(JSON.stringify(measurement), /SECRET-REASONING/);
  const noAssistant = setup(() => stream(reasoning + completed([{ type: "reasoning" }]), false));
  const result = await binding(query, 3, noAssistant.deps);
  assert.match(result.error ?? "", /invalid output size/);
  assert.doesNotMatch(result.error ?? "", /SECRET-REASONING/);
  assert.deepEqual(result.items, []);
});

test("lifecycle snapshots allow empty output but refuse a tool even before valid completion", async () => {
  for (const type of ["response.created", "response.in_progress", "response.queued"]) {
    for (const output of [[], [{ type: "function_call", id: "SECRET-ID" }]]) {
      const f = setup(() => stream(sse({ type, response: { output } }) + completed([message('{"ranked":[1]}')])));
      const answer = await binding(query, 3, f.deps);
      if (output.length) assert.match(answer.error ?? "", /unsupported lifecycle output/);
      else assert.deepEqual(answer.titles, ["Synthetic violet flower"]);
      assert.doesNotMatch(answer.error ?? "", /SECRET-ID/);
      assert.equal(f.calls.length, 2);
    }
  }
});

test("a stream that never closes hits the same deadline and does not produce a proposal", async () => {
  const f = setup(() => new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } }));
  const result = await binding(query, 3, { ...f.deps, codexTransport: { ...f.deps.codexTransport, timeoutMs: 25 } });
  assert.match(result.error ?? "", /timed out/);
  assert.equal(f.calls.length, 2);
});
