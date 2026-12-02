// Tests for the local-ranker `verify` checks (issue #1069): token parity, the
// per-device verdicts and the host record, against an in-memory runtime. No
// model, no onnxruntime, no network.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { pairIds } from "./confluence-local-encode.mts";
import type { Device } from "./confluence-local-manifest.mts";
import type { Runtime } from "./confluence-local-scorer.mts";
import { deviceVerdict, idsDigest, loadProbe, tokenParity, verifyHost } from "./local-ranker/probe.mts";
import { fakeCache } from "./local-ranker.fixture.mts";

const enc = (text: string) => [...text].map((c) => 100 + (c.charCodeAt(0) % 50));
const PAIRS = [{ query: "hi", passage: "a panda" }, { query: "what is a panda", passage: "the giant panda" }];
const LOGITS = [-9, 6];

function probeOf(logits: readonly number[] = LOGITS, digests = PAIRS.map((p) => idsDigest(pairIds(enc(p.query), enc(p.passage))))) {
  return { pairs: PAIRS, reference: { pairs: digests.map((ids_sha256, i) => ({ ids_sha256, logit: logits[i]! })) } };
}

interface FakeOptions { backends?: string[]; createError?: Error; runError?: Error; logits?: number[] }

// One session per device; each session answers the logits in call order.
function fakeRuntime(o: FakeOptions = {}) {
  const seen = { creates: [] as unknown[], released: 0 };
  class Tensor {
    readonly data: BigInt64Array;
    constructor(_type: "int64", data: BigInt64Array, _dims: number[]) { this.data = data; }
  }
  class Tokenizer {
    encode(text: string) { return { ids: enc(text) }; }
    token_to_id(token: string) { return token === "<s>" ? 0 : token === "</s>" ? 2 : undefined; }
  }
  const rt: Runtime = {
    ort: {
      InferenceSession: {
        async create(_file, options) {
          seen.creates.push(options.executionProviders);
          if (o.createError) throw o.createError;
          let call = 0;
          return {
            inputNames: ["input_ids", "attention_mask"], outputNames: ["logits"],
            async run() {
              if (o.runError) throw o.runError;
              return { logits: { data: [(o.logits ?? LOGITS)[call++]!] } };
            },
            async release() { seen.released++; },
          };
        },
      },
      Tensor,
      ...(o.backends ? { listSupportedBackends: () => o.backends!.map((name) => ({ name })) } : {}),
    },
    tokenizers: { Tokenizer },
  };
  return { rt, seen };
}

test("loadProbe expands repeated text and refuses a reference that does not cover every pair", (t) => {
  const box = fakeCache();
  t.after(box.remove);
  const file = path.join(box.home, "probe.json");
  writeFileSync(file, JSON.stringify({ pairs: [{ query: "q", passage: { repeat: "ab", times: 3 } }], reference: null }));
  assert.deepEqual(loadProbe(file), { pairs: [{ query: "q", passage: "ababab" }], reference: null });
  writeFileSync(file, JSON.stringify({ pairs: [{ query: "q", passage: "p" }], reference: { pairs: [] } }));
  assert.throws(() => loadProbe(file), /does not cover every pair/);
});

test("token parity is ok for the reference ids, fail for a changed digest and missing without a reference", (t) => {
  const box = fakeCache();
  t.after(box.remove);
  const { rt } = fakeRuntime();
  assert.equal(tokenParity(rt, box.models, probeOf()), "ok");
  assert.equal(tokenParity(rt, box.models, probeOf(LOGITS, [idsDigest([0]), idsDigest([1])])), "fail");
  assert.equal(tokenParity(rt, box.models, { pairs: PAIRS, reference: null }), "missing");
});

test("a device within tolerance and in the reference order is ok with its max delta; the session is released", async (t) => {
  const box = fakeCache();
  t.after(box.remove);
  const { rt, seen } = fakeRuntime({ backends: ["dml", "cpu"], logits: [-9.002, 6.001] });
  const verdict = await deviceVerdict(rt, box.models, "dml", probeOf());
  assert.equal(verdict.ok, true);
  assert.ok(Math.abs(verdict.maxDelta! - 0.002) < 1e-9);
  assert.equal(seen.released, 1);
});

test("device verdicts name the reason a device is disabled", async (t) => {
  const box = fakeCache();
  t.after(box.remove);
  const cases: [string, FakeOptions, Device, { ok: false; reason: string }][] = [
    ["no execution provider", { backends: ["cpu"] }, "dml", { ok: false, reason: "no-ep" }],
    ["a GPU that fails to start", { createError: new Error("device lost") }, "dml", { ok: false, reason: "ep-init" }],
    ["out of memory at load", { createError: new Error("bad_alloc") }, "cpu", { ok: false, reason: "oom" }],
    ["out of memory while scoring", { runError: new Error("failed to allocate") }, "cpu", { ok: false, reason: "oom" }],
    ["a failing score", { runError: new Error("broken graph") }, "cpu", { ok: false, reason: "probe" }],
  ];
  for (const [name, options, device, expected] of cases) {
    assert.deepEqual(await deviceVerdict(fakeRuntime(options).rt, box.models, device, probeOf()), expected, name);
  }
});

test("a device outside tolerance, or within it but in another order, fails the probe with its delta", async (t) => {
  const box = fakeCache();
  t.after(box.remove);
  const far = await deviceVerdict(fakeRuntime({ logits: [-9, 6.1] }).rt, box.models, "cpu", probeOf());
  assert.equal(far.ok, false);
  assert.equal(far.reason, "probe");
  assert.ok(Math.abs(far.maxDelta! - 0.1) < 1e-9);
  // 1.004/1.006 and 1.006/1.004 differ by 0.002 each but land on opposite sides of the 0.01 grid.
  const swapped = await deviceVerdict(fakeRuntime({ logits: [1.006, 1.004] }).rt, box.models, "cpu", probeOf([1.004, 1.006]));
  assert.equal(swapped.ok, false);
  assert.equal(swapped.reason, "probe");
  assert.ok(swapped.maxDelta! <= 0.005);
});

test("verifyHost records the tokens and each device in order, or the missing reference", async (t) => {
  const box = fakeCache();
  t.after(box.remove);
  const { rt, seen } = fakeRuntime({ backends: ["cpu"] });
  assert.deepEqual(await verifyHost(rt, box.models, ["dml", "cpu"], "m1", probeOf()), {
    schema: 1, manifest: "m1", reference: "ok", tokens: "ok", devices: { dml: { ok: false, reason: "no-ep" }, cpu: { ok: true, maxDelta: 0 } } });
  assert.deepEqual(seen.creates, [["cpu"]], "a device without its execution provider is never loaded");
  assert.deepEqual(await verifyHost(rt, box.models, ["cpu"], "m1", { pairs: PAIRS, reference: null }),
    { schema: 1, manifest: "m1", reference: "missing", tokens: "missing", devices: {} });
});
