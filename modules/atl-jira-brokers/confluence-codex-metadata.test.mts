import assert from "node:assert/strict";
import test from "node:test";

import { probeCodexTransport } from "./confluence-codex-cli.mts";
import { binding, completed, delta, message, query, setup, sse, stream } from "./codex-responses.fixture.mts";

const modelHeader = sse({ type: "response.metadata", headers: { "openai-model": "gpt-6.1-terra" } });

test("model-only metadata for Terra is accepted before a validated completion", async () => {
  const f = setup(() => stream(delta("OK-1020").repeat(8) + modelHeader + completed([message("OK-1020")])));
  assert.equal((await probeCodexTransport(f.deps.codexTransport)).status, "pass");
  assert.equal(f.calls.length, 2);
});

const responseId = "resp_synthetic_codex";
const lifecycle = (id = responseId, type = "response.created") => sse({ type, response: { id } });
const vendorEvent = (metadata: unknown, fields: Record<string, unknown> = {}) => sse({
  type: "response.metadata", metadata, response_id: responseId, sequence_number: 1, ...fields,
});
const moderation = (advisory: unknown) => ({ openai_chatgpt_moderation_metadata: advisory });
const advisory = moderation({
  generation: { arbitrary_flag: false, details: [{ key: "safety_block", text: "function_call" }] },
  opaque_score: 0, another_label: "final_answer_moderation", unknown_fields: null,
});

test("Terra accepts bound advisory moderation before releasing exactly one ranked assistant text", async () => {
  const start = lifecycle() + vendorEvent(advisory) + lifecycle(responseId, "response.in_progress");
  const f = setup(() => stream(start + delta('{"ranked":[999]}') + completed([message('{"ranked":[1]}')], undefined, responseId)));
  const result = await binding(query, 3, f.deps);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.items?.map((item) => item.title), ["Synthetic violet flower"]);
  assert.equal(f.calls.length, 2);
});

test("advisory moderation preserves terminal output guards", async () => {
  const start = lifecycle() + vendorEvent(advisory) + delta('{"ranked":[1]}');
  const answer = message('{"ranked":[1]}');
  for (const [end, error] of [
    ["", /ended before completion/],
    [vendorEvent({}).replace("event: response.metadata", "event: response.created"), /malformed stream event/],
    [completed([answer], "wrong-model", responseId), /unexpected response model/],
    ...[undefined, "", "SECRET-OTHER"].map((id) => [completed([answer], undefined, id), /response ID mismatch/] as const),
    [completed([answer], undefined, responseId).replace('"status":"completed"', '"status":"incomplete"'), /invalid completion status/],
    [completed([answer, { type: "function_call" }], undefined, responseId), /unsupported output/],
    [completed([{ ...answer, content: [{ type: "refusal" }] }], undefined, responseId), /refusal/],
    [completed([message('{"ranked":[999]}')], undefined, responseId), /invalid ranking/],
  ] as const) {
    const result = await binding(query, 3, setup(() => stream(start + end)).deps);
    assert.match(result.error ?? "", error);
    assert.doesNotMatch(result.error ?? "", /SECRET/);
    assert.deepEqual(result.items, []);
  }
});

test("duplicate stream fields cannot overwrite a refusal or tool item", async () => {
  const start = lifecycle() + vendorEvent(advisory);
  const normal = message('{"ranked":[1]}');
  const end = completed([normal], undefined, responseId);
  const snapshot = lifecycle(responseId, "response.in_progress")
    .replace(`"id":"${responseId}"`, `"id":"${responseId}","output":[{"type":"function_call"}],"output":[]`);
  const item = sse({ type: "response.output_item.done", item: normal })
    .replace('"item":', '"item":{"type":"function_call"},"\\u0069tem":');
  const part = sse({ type: "response.content_part.done", part: normal.content[0] })
    .replace('"part":', '"part":{"type":"refusal"},"part":');
  const terminal = end.replace('"type":"output_text"', '"type":"refusal","t\\u0079pe":"output_text"');
  for (const suffix of [snapshot + end, item + end, part + end, terminal]) {
    const result = await binding(query, 3, setup(() => stream(start + suffix)).deps);
    assert.match(result.error ?? "", /malformed stream event/);
    assert.deepEqual(result.items, []);
  }
});

for (const [label, metadata, sequence] of [
  ["empty metadata", {}, 0],
  ["empty verification recommendations", { openai_verification_recommendation: [] }, 2],
] as const) {
  test(`Terra accepts ${label} bound to the same lifecycle and completed response`, async () => {
    const events = modelHeader + lifecycle() + vendorEvent(metadata, { sequence_number: sequence });
    const output = [{ ...message("OK-1020"), id: "msg_synthetic" }, { type: "reasoning", id: "rs_synthetic" }];
    const f = setup(() => stream(events + completed(output, undefined, responseId)));
    assert.equal((await probeCodexTransport(f.deps.codexTransport)).status, "pass");
    assert.equal(f.calls.length, 2);
  });
}

test("vendor metadata rejects policy signals, unsupported shapes and invalid bindings", async () => {
  const nested = (fields: object) => vendorEvent(moderation({ generation: { opaque: [fields] } }));
  for (const [label, event] of [
    ...[[], null, "SECRET-MODERATION"].map((value) => ["malformed moderation", vendorEvent(moderation(value))] as const),
    ["safety block", nested({ safety_block: null })], ["safety recourse", nested({ safety_recourse: false })],
    ["final answer moderation", nested({ final_answer_moderation: {} })], ["refusal", nested({ type: "refusal" })],
    ["tool call", nested({ type: "function_call" })], ["MCP list tools", nested({ type: "mcp_list_tools" })],
    ["local shell tool call", nested({ type: "local_shell_call" })], ["additional tools", nested({ type: "additional_tools" })],
    ["moderation with unknown sibling", vendorEvent({ ...advisory, unknown: [] })],
    ["moderation with recommendations", vendorEvent({ ...advisory, openai_verification_recommendation: [] })],
    ["moderation with headers", vendorEvent(advisory, { headers: { "openai-model": "gpt-6.1-terra" } })],
    ["moderation with wrong response ID", vendorEvent(advisory, { response_id: "SECRET-RESPONSE" })],
    ["guardian", vendorEvent({ guardian: { item_id: "SECRET-ITEM", requires_review: true } })],
    ["nested safety buffering", vendorEvent({ type: "safety_buffering" })],
    ["top-level safety buffering", vendorEvent({}, { safety_buffering: { reasons: ["SECRET-REASON"] } })],
    ["nonempty recommendations", vendorEvent({ openai_verification_recommendation: ["SECRET-RECOMMENDATION"] })],
    ["malformed recommendations", vendorEvent({ openai_verification_recommendation: null })],
    ["mixed metadata", vendorEvent({ openai_verification_recommendation: [], unknown: [] })],
    ["unknown metadata", vendorEvent({ unknown: [] })],
    ["array metadata", vendorEvent([])],
    ["null metadata", vendorEvent(null)],
    ["missing metadata", vendorEvent(undefined)],
    ["unknown envelope field", vendorEvent({}, { unknown: [] })],
    ["missing response ID", vendorEvent({}, { response_id: undefined })],
    ["empty response ID", vendorEvent({}, { response_id: "" })],
    ["wrong response ID", vendorEvent({}, { response_id: "SECRET-RESPONSE" })],
    ["missing sequence", vendorEvent({}, { sequence_number: undefined })],
    ["negative sequence", vendorEvent({}, { sequence_number: -1 })],
    ["fractional sequence", vendorEvent({}, { sequence_number: 0.5 })],
    ["unsafe sequence", vendorEvent({}, { sequence_number: Number.MAX_SAFE_INTEGER + 1 })],
    ["string sequence", vendorEvent({}, { sequence_number: "1" })],
  ] as const) {
    const f = setup(() => stream(lifecycle() + event + completed([message('{"ranked":[1]}')], undefined, responseId)));
    const result = await binding(query, 3, f.deps);
    assert.equal(result.error,
      "semantic search did not run: Codex inference: unsupported output event (event=response-extension, ordinal=2)", label);
    assert.deepEqual(result.items, [], label);
    assert.equal(f.calls.length, 2, label);
  }
});

test("vendor metadata rejects keys hidden by duplicate JSON properties", async () => {
  for (const [label, fields] of [
    ["type", '"type":"error","metadata":{}'],
    ["response_id", '"response_id":false,"metadata":{}'],
    ["sequence_number", '"sequence_number":0,"metadata":{}'],
    ["metadata", '"metadata":{"safety_buffering":{}},"metadata":{}'],
    ["recommendation", '"metadata":{"openai_verification_recommendation":[0],"openai_verification_recommendation":[]}'],
    ["overwritten moderation", '"metadata":{"openai_chatgpt_moderation_metadata":{"safety_block":null},"openai_chatgpt_moderation_metadata":{}}'],
    ["overwritten advisory branch", '"metadata":{"openai_chatgpt_moderation_metadata":{"opaque":{"safety_block":null},"op\\u0061que":{}}}'],
    ["overwritten advisory envelope", '"metadata":{"safety_block":null},"metad\\u0061ta":{"openai_chatgpt_moderation_metadata":{}}'],
  ] as const) {
    const raw = `{"response_id":"${responseId}","sequence_number":1,${fields},"type":"response.metadata"}`;
    const event = `event: response.metadata\r\ndata: ${raw}\r\n\r\n`;
    const result = await binding(query, 3, setup(() => stream(lifecycle() + event + completed([message('{"ranked":[1]}')], undefined, responseId))).deps);
    assert.match(result.error ?? "", /malformed stream event$/, label);
    assert.deepEqual(result.items, [], label);
  }
});

test("vendor metadata rejects a missing, late or conflicting lifecycle ID", async () => {
  const noId = sse({ type: "response.created", response: {} });
  for (const [label, start, error] of [
    ["missing", noId + vendorEvent({}), /unsupported output event/],
    ["late", vendorEvent({}) + lifecycle(), /unsupported output event/],
    ["conflict before metadata", lifecycle("SECRET-OTHER") + lifecycle() + vendorEvent({}), /unsupported output event/],
    ["conflict after metadata", lifecycle() + vendorEvent({}) + lifecycle("SECRET-OTHER", "response.in_progress"), /response ID mismatch/],
    ["missing after metadata", lifecycle() + vendorEvent({}) + noId, /response ID mismatch/],
  ] as const) {
    const f = setup(() => stream(start + completed([message('{"ranked":[1]}')], undefined, responseId)));
    const result = await binding(query, 3, f.deps);
    assert.match(result.error ?? "", error, label);
    assert.doesNotMatch(result.error ?? "", /SECRET/, label);
    assert.deepEqual(result.items, [], label);
  }
});

for (const [label, duplicate] of [
  ["response ID", (event: string) => event.replace(`"id":"${responseId}"`, `"id":"SECRET-OTHER","\\u0069d":"${responseId}"`)],
  ["response object", (event: string) => event.replace('"response":', '"response":{"id":"SECRET-OTHER"},"res\\u0070onse":')],
] as const) {
  const terminal = completed([message('{"ranked":[1]}')], undefined, responseId);
  for (const [phase, start, end] of [
    ["lifecycle", duplicate(lifecycle()), terminal],
    ["completed", lifecycle(), duplicate(terminal)],
  ] as const) {
    test(`stream rejects an ambiguous ${phase} ${label}`, async () => {
      for (const metadata of ["", modelHeader, vendorEvent({})]) {
        const result = await binding(query, 3, setup(() => stream(start + metadata + end)).deps);
        assert.match(result.error ?? "", /malformed stream event$/);
        assert.deepEqual(result.items, []);
      }
    });
  }
}

test("metadata rejects wrong models, malformed headers and additional fields", async () => {
  const expected = { "openai-model": "gpt-6.1-terra" };
  for (const [label, fields] of [
    ["missing headers", {}],
    ["null headers", { headers: null }],
    ["array headers", { headers: [expected] }],
    ["string headers", { headers: "SECRET-HEADER" }],
    ["non-string model", { headers: { "openai-model": { value: "SECRET-MODEL" } } }],
    ["wrong model", { headers: { "openai-model": "SECRET-MODEL" } }],
    ["another header", { headers: { ...expected, "openai-account": "SECRET-ACCOUNT" } }],
    ["nested moderation", { headers: expected, metadata: { openai_chatgpt_moderation_metadata: "SECRET-MODERATION" } }],
    ["top-level safety buffering", { headers: expected, safety_buffering: { reasons: ["SECRET-REASON"] } }],
  ] as const) {
    const event = sse({ type: "response.metadata", ...fields });
    const f = setup(() => stream(event + completed([message('{"ranked":[1]}')])));
    const result = await binding(query, 3, f.deps);
    assert.equal(result.error,
      "semantic search did not run: Codex inference: unsupported output event (event=response-extension, ordinal=1)", label);
    assert.deepEqual(result.items, [], label);
    assert.equal(f.calls.length, 2, label);
  }
});

for (const [key, raw] of [
  ["headers", '{"type":"response.metadata","headers":{"openai-account":"SECRET-ACCOUNT"},"headers":{"openai-model":"gpt-6.1-terra"}}'],
  ["openai-model", '{"type":"response.metadata","headers":{"openai-model":"SECRET-MODEL","openai-model":"gpt-6.1-terra"}}'],
] as const) {
  test(`metadata rejects a duplicate ${key} key before clean completion`, async () => {
    const event = `event: response.metadata\r\ndata: ${raw}\r\n\r\n`;
    const f = setup(() => stream(event + completed([message('{"ranked":[1]}')])));
    const result = await binding(query, 3, f.deps);
    assert.match(result.error ?? "", /malformed stream event$/);
    assert.deepEqual(result.items, []);
    assert.equal(f.calls.length, 2);
  });
}

for (const [label, eventFor] of [
  ["output item", (item: object) => ({ type: "response.output_item.done", item })],
  ["lifecycle snapshot", (item: object) => ({ type: "response.in_progress", response: { output: [item] } })],
] as const) {
  test(`${label} rejects unsafe assistant content before a clean completion`, async () => {
    const normal = message('{"ranked":[1]}');
    for (const [content, error] of [
      [[...normal.content, { type: "refusal", refusal: "SECRET-REFUSAL" }], /Codex inference: refusal$/],
      [[{ type: "function_call", name: "SECRET-CALL" }], /unsupported (lifecycle output|output event)/],
      [[{ type: "SECRET-OTHER", text: "SECRET-TEXT" }], /unsupported (lifecycle output|output event)/],
      [[{ type: "output_text", text: { value: "SECRET-TEXT" } }], /unsupported (lifecycle output|output event)/],
      [null, /unsupported (lifecycle output|output event)/],
    ] as const) {
      const f = setup(() => stream(sse(eventFor({ ...normal, content })) + completed([normal])));
      const result = await binding(query, 3, f.deps);
      assert.match(result.error ?? "", error);
      assert.doesNotMatch(result.error ?? "", /SECRET/);
      assert.deepEqual(result.items, []);
      assert.equal(f.calls.length, 2);
    }
  });

  test(`${label} accepts empty or text-only assistant content before a clean completion`, async () => {
    const normal = message("OK-1020");
    const events = [undefined, [], [{ type: "output_text", text: "" }], normal.content]
      .map((content) => sse(eventFor({ ...normal, status: "in_progress", content }))).join("");
    const f = setup(() => stream(events + completed([normal])));
    assert.equal((await probeCodexTransport(f.deps.codexTransport)).status, "pass");
  });
}
