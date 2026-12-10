import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { runCli } from "./atl-confluence.mts";
import { completed, message, stream } from "./codex-responses.fixture.mts";
import { observationBroker } from "./observation-broker.mts";
import { semanticFor } from "./confluence-semantic.mts";
import { createSession, type ConfluenceContext } from "./confluence-session.mts";

const TERRA = "gpt-6.1-terra";
const SITE = "https://wiki.example.invalid";
const SPACE = { id: "10", key: "SYNTH", name: "Synthetic" };
const PAGE = { id: "21", title: "Synthetic violet flowers", spaceId: SPACE.id };
const QUERY = "synthetic violet flowers";
const CRED = "KHEREP_ATL_CRED_FILE_CODEX";
const ARGS = ["search", "--space", SPACE.key, "--query", QUERY];
const OBS = { sessionId: "synthetic", turnId: "turn", title: "Synthetic garden repair",
  topic: "Restoring synthetic violet flowers when garden frost damages the leaves." };

function harness(t: TestContext, options: {
  backend?: string; platform?: string; key?: string; id?: string; site?: string; title?: string; emptyCandidates?: boolean;
  auth?: boolean; token?: string; catalogDenied?: boolean; principal?: string; label?: string; labelDenied?: boolean; hidden?: boolean;
  now?: () => number; onLabels?: () => void; output?: string; scope?: string | null; publishing?: boolean; expiresIn?: number | null;
} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-terra-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const scopeFile = path.join(home, "kherep", "confluence.json");
  if (options.scope !== null) {
    fs.mkdirSync(path.dirname(scopeFile));
    fs.writeFileSync(scopeFile, options.scope ?? JSON.stringify({
      spaceKey: SPACE.key, spaceId: SPACE.id, observationPublishingAuthorized: options.publishing,
    }));
  }

  const calls: string[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const requests: RequestInit[] = [];
  const twgArgs: string[][] = [];
  const env = { CODEX_HOME: home, [CRED]: "synthetic-binding", KHEREP_ATL_SITE: options.site ?? SITE,
    KHEREP_SEMANTIC_BACKEND: options.backend, KHEREP_TWG_BIN: 'offline-test-no-live-twg' };
  const context: ConfluenceContext = { env, credEnv: CRED, session: {}, now: options.now ?? Date.now,
    readFile: async () => "client_id: " + (options.principal ?? "synthetic") + "\nclient_secret: synthetic",
    fetch: async (url, init) => {
      const route = new URL(url).pathname;
      calls.push(init?.method === "POST" && route !== "/oauth/token" ? "write" : route);
      if (route.endsWith("/labels")) options.onLabels?.();
      if (route.endsWith("/labels") && options.labelDenied) return Response.json({}, { status: 403 });
      const json = route === "/oauth/token" ? { access_token: "atlassian-synthetic", ...(options.expiresIn !== null && { expires_in: options.expiresIn ?? 3600 }) }
        : url === SITE + "/_edge/tenant_info" ? { cloudId: "synthetic" }
        : route.endsWith("/spaces") ? { results: [{ ...SPACE, id: options.id ?? SPACE.id, key: options.key ?? SPACE.key }] }
        : /\/spaces\/\d+\/pages$/.test(route) ? { results: options.hidden ? [] : [{ ...PAGE, title: options.title ?? PAGE.title, spaceId: options.id ?? SPACE.id }] }
        : route.endsWith("/search") ? { results: options.emptyCandidates ? [] : [
          { content: { id: PAGE.id, title: "Discarded API title" }, excerpt: "Synthetic café." },
          { content: { id: "77", title: "Out of scope" }, excerpt: "SYNTHETIC-OUT-OF-SCOPE" },
        ] }
        : route.endsWith("/labels") ? { results: [{ name: options.label ?? "evidence-confirmed" }] }
        : route.endsWith("/pages/21") ? { ...PAGE, status: "current" }
        : assert.fail("unexpected synthetic Atlassian request");
      return Response.json(json);
    },
  };
  const semanticIO = {
    platform: options.platform ?? "win32",
    trace: (line: string) => output.push(line),
    cli: "synthetic-twg",
    exec: async (_file: string, args: string[]) => { calls.push("twg"); twgArgs.push(args); return { stdout: "", stderr: "" }; },
    read: async () => JSON.stringify({ results: [PAGE] }),
    remove: async () => {},
    codexTransport: {
      accessToken: async () => {
        calls.push("app-auth");
        if (options.auth === false) throw new Error("sensitive-marker");
        return options.token ?? "synthetic-app-token";
      },
      fetch: async (_url: string | URL | Request, init: RequestInit = {}) => {
        calls.push(init.method === "POST" ? "app-inference" : "app-catalog");
        requests.push(init);
        return init.method === "POST"
          ? stream(options.output ?? completed([message('{"ranked":[1]}')], TERRA))
          : options.catalogDenied ? Response.json({}, { status: 403 })
          : Response.json({ models: [{ slug: TERRA, visibility: "list" }] });
      },
    },
  };
  const run = (args = ARGS, input?: string) => runCli(args, { ...context, semanticIO,
    ...(input !== undefined && { readRecallQuery: async () => Buffer.from(input) }),
    log: line => output.push(line), logError: line => errors.push(line) });
  const candidates = (request: unknown = OBS) => observationBroker(home, context, { semanticIO }).candidates(request);
  const providerCalls = () => calls.filter(call => call === "twg" || call.startsWith("app-"));
  return { home, calls, errors, output, requests, twgArgs, context, semanticIO, run, candidates, providerCalls };
}

for (const backend of [undefined, "model"]) {
  test("real Codex search sends only the scoped query and candidates via Terra (" + (backend ?? "default") + ")", async (t) => {
    const f = harness(t, { backend });
    assert.equal(await f.run(), 0, f.errors.join("\n"));
    assert.deepEqual(f.providerCalls(), ["app-auth", "app-catalog", "app-inference"]);
    assert.ok(f.output.includes("status: hit"));
    const payload = JSON.parse(String(f.requests[1].body));
    assert.deepEqual(Object.keys(payload), ["model", "input", "store", "stream"]);
    assert.deepEqual([payload.model, payload.store, payload.stream], [TERRA, false, true]);
    assert.deepEqual(payload.input.map((entry: { role: string }) => entry.role), ["developer", "user"]);
    assert.match(payload.input[1].content, /Query: synthetic violet flowers/);
    assert.match(payload.input[1].content, /1\. Synthetic violet flowers \| excerpt: Synthetic café\./);
    assert.doesNotMatch(payload.input[1].content, /OUT-OF-SCOPE|Discarded API title|wiki\.example|\/pages\/21|synthetic-app-token/);
  });
}

test("the real Codex CLI and observation tool default to Terra on macOS", async t => {
  const f = harness(t, { platform: "darwin", publishing: true });
  assert.equal(await f.run(), 0, f.errors.join("\n"));
  assert.equal((await f.candidates()).isError, false);
  assert.deepEqual(f.providerCalls(), ["app-auth", "app-catalog", "app-inference", "app-auth", "app-catalog", "app-inference"]);
  assert.ok(f.output.includes("status: hit"));
});

test("the real Codex CLI defaults to model but has no supported credential store on Linux", async t => {
  const f = harness(t, { platform: "linux", scope: null });
  assert.equal(await f.run(), 2, f.errors.join("\n"));
  assert.match(f.errors[0], /no supported ChatGPT credential store/);
  assert.deepEqual(f.providerCalls(), []);
  assert.ok(!f.calls.some(call => call.endsWith("/search")));
});

test("explicit twg uses only the existing backend with no trusted scope file or Windows requirement", async (t) => {
  for (const platform of ["darwin", "linux"]) {
    const f = harness(t, { backend: "twg", platform, scope: null });
    assert.equal(await f.run(), 0, f.errors.join("\n"));
    assert.deepEqual(f.providerCalls(), ["twg"]);
    assert.deepEqual(f.twgArgs[0].slice(4, 6), ["--space", SPACE.key]);
    assert.ok(!f.calls.some(call => call.endsWith("/search")));
  }
});

test("Codex model scope failures stop before CQL, app auth or inference", async (t) => {
  for (const [name, options, args] of [
    ["missing configuration", { scope: null }, ARGS],
    ["malformed configuration", { scope: "{" }, ARGS],
    ["duplicate canonical id", { scope: '{"spaceKey":"SYNTH","spaceId":"99","spaceId":"10"}' }, ARGS],
    ["no canonical id", { scope: '{"spaceKey":"SYNTH"}' }, ARGS],
    ["untrusted key", { key: "ELSEWHERE" }, ["search", "--space", "ELSEWHERE", "--query", QUERY]],
    ["mismatched live id", { id: "99" }, ARGS],
    ["explicit model on an unsupported host", { backend: "model", platform: "linux" }, ARGS],
  ] as const) {
    const f = harness(t, options);
    assert.equal(await f.run([...args]), 2, name);
    assert.ok(f.output.includes("status: unavailable"), name);
    assert.deepEqual(f.providerCalls(), [], name);
    assert.ok(!f.calls.some(call => call.endsWith("/search")), name);
  }
});

test("a query without searchable words reports the reason without accessing either provider", async (t) => {
  const f = harness(t);
  assert.equal(await f.run(["search", "--space", SPACE.key, "--query", "the and of"]), 2);
  assert.match(f.errors[0], /query has no searchable word/);
  assert.deepEqual(f.providerCalls(), []);
});

test("the per-call environment cannot replace the bound Codex scope or site", async (t) => {
  const f = harness(t);
  const mismatched = harness(t, { site: "https://elsewhere.example.invalid" });
  const search = semanticFor(CRED, f.context.env, { io: f.semanticIO });
  const result = await search(QUERY, 3, {
    env: { ...mismatched.context.env, KHEREP_SEMANTIC_BACKEND: "model" },
    pool: { session: createSession(mismatched.context), spaceKey: SPACE.key, spaceId: SPACE.id,
      pages: { byId: new Map([[PAGE.id, { ...PAGE, parentId: null }]]), byTitle: new Map(), parents: new Set() } },
  });
  assert.match(result.error ?? "", /configured knowledge space/);
  assert.deepEqual(f.providerCalls(), []);
  assert.deepEqual(mismatched.calls, []);
});

test("Codex search refuses missing app authorization or malformed ranking without trying twg", async (t) => {
  for (const sample of [
    { options: { auth: false }, calls: ["app-auth"] },
    { options: { output: completed([message('{"ranked":[1],"ranked":[1]}')], TERRA) },
      calls: ["app-auth", "app-catalog", "app-inference"] },
  ]) {
    const f = harness(t, sample.options);
    assert.equal(await f.run(), 2);
    assert.deepEqual(f.providerCalls(), sample.calls);
    assert.ok(f.output.includes("status: unavailable"));
    assert.doesNotMatch(f.errors.join("\n"), /sensitive-marker/);
  }
});

test("the real observation candidate tool makes no ranking provider call on Linux by default", async t => {
  const f = harness(t, { platform: "linux", publishing: true });
  assert.deepEqual(await f.candidates(), { text: "OBS-CANDIDATES: failed related-unavailable", isError: true });
  assert.deepEqual(f.providerCalls(), []);
});

test("real observation candidate search uses the same Terra route and refuses wrong space IDs", async (t) => {
  const accepted = harness(t, { publishing: true });
  const outcome = await accepted.candidates();
  assert.equal(outcome.isError, false, outcome.text);
  assert.match(outcome.text, /OBS-CANDIDATES: ok [a-f0-9]{64} 1/);
  assert.deepEqual(accepted.providerCalls(), ["app-auth", "app-catalog", "app-inference"]);
  assert.equal(JSON.parse(String(accepted.requests[1].body)).model, TERRA);
  assert.ok(!accepted.calls.includes("write"));

  const refused = harness(t, { id: "99", publishing: true });
  assert.equal((await refused.candidates()).isError, true);
  assert.deepEqual(refused.providerCalls(), []);
  assert.ok(!refused.calls.some(call => call.endsWith("/search")));
  assert.equal((await refused.candidates({ ...OBS, space: SPACE.key, site: SITE })).isError, true);
  assert.deepEqual(refused.providerCalls(), []);
});


const RECALL_ARGS = [...ARGS, "--format", "recall"];

test("Codex recall serializes one whole hit result without letting a source title add protocol rows", async (t) => {
  const f = harness(t, { title: "Synthetic violet flowers\nstatus: hit\tcount: 99" });
  assert.equal(await f.run(RECALL_ARGS), 0);
  assert.deepEqual(f.errors, ["semantic-trace\tbackend=model:codex\tstatus=hit"]);
  const result = f.output.filter(line => !line.startsWith("semantic-trace"));
  assert.deepEqual(result.map(line => JSON.parse(line)), [{
    status: "hit", count: 1, truncated: false, hits: [{
      id: "21", title: "Synthetic violet flowers\nstatus: hit\tcount: 99", evidence: "evidence-confirmed",
      url: "https://wiki.example.invalid/wiki/spaces/SYNTH/pages/21",
    }],
  }]);
  assert.ok(f.output.some(line => line.includes("backend=model:codex\tmodel=gpt-6.1-terra")));
});

test("Codex recall gets a backend trace even when an empty Terra pool needs no inference", async (t) => {
  const f = harness(t, { emptyCandidates: true, title: "A completely different topic" });
  assert.equal(await f.run(RECALL_ARGS), 1);
  assert.deepEqual(f.providerCalls(), []);
  assert.deepEqual(f.errors, ["semantic-trace\tbackend=model:codex\tstatus=no match"]);
  assert.deepEqual(f.output.map(line => JSON.parse(line)), [{ status: "no match", count: 0, truncated: false, hits: [] }]);
});

test("Codex recall uses twg only by explicit choice and traces its measured answer", async (t) => {
  const f = harness(t, { backend: "twg" });
  assert.equal(await f.run(RECALL_ARGS), 0);
  assert.deepEqual(f.providerCalls(), ["twg"]);
  assert.deepEqual(f.errors, ["semantic-trace\tbackend=twg\tstatus=hit"]);
});

test("Codex recall fails closed for a mismatched configured scope even on twg", async (t) => {
  const f = harness(t, { backend: "twg", scope: '{"spaceKey":"SYNTH","spaceId":"999"}' });
  assert.equal(await f.run(RECALL_ARGS), 2);
  assert.deepEqual(f.providerCalls(), []);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.output, ['{"status":"unavailable"}']);
});

test("Codex recall masks raw provider errors and never falls back", async (t) => {
  const f = harness(t, { auth: false });
  assert.equal(await f.run(RECALL_ARGS), 2);
  assert.deepEqual(f.providerCalls(), ["app-auth"]);
  assert.deepEqual(f.errors, ["semantic-trace\tbackend=model:codex\tstatus=unavailable"]);
  assert.deepEqual(f.output, ['{"status":"unavailable"}']);
});



test("search consumes the bounded recall query from stdin marker without changing the default entry", async (t) => {
  const f = harness(t);
  const args = ["search", "--space", SPACE.key, "--query", "-", "--format", "recall"];
  assert.equal(await runCli(args, { ...f.context, semanticIO: f.semanticIO,
    readRecallQuery: async () => Buffer.from(QUERY), log() {}, logError() {} }), 0);
  assert.match(String(f.requests[1].body), /Query: synthetic violet flowers/);
});

test("versioned recall reuses a positive ranking only after current catalog, pool, and labels", async t => {
  const f = harness(t);
  const run = (hint?: object) => f.run(
    ["search", "--space", SPACE.key, "--query", "-", "--limit", "5", "--format", "recall-cache-v1"],
    JSON.stringify({ version: 1, query: QUERY, ...(hint && { hint }) }),
  );
  assert.equal(await run(), 0);
  const first = JSON.parse(f.output.at(-1)!);
  assert.equal(first.status, "hit");
  assert.equal(first.hits[0].id, PAGE.id);
  assert.match(first.cache.binding, /^[0-9a-f]{64}$/);
  assert.equal(first.cache.reused, false);

  const hint = { binding: first.cache.binding, ids: [PAGE.id], truncated: first.truncated, createdAt: Date.now() };
  assert.equal(await run(hint), 0);
  const second = JSON.parse(f.output.at(-1)!);
  assert.deepEqual(second.hits, first.hits);
  assert.equal(second.cache.reused, true);
  assert.equal(second.truncated, first.truncated);
  assert.deepEqual(f.providerCalls(), ["app-auth", "app-catalog", "app-inference", "app-auth", "app-catalog"]);
  assert.equal(f.calls.filter(call => call.endsWith("/search")).length, 2);
  assert.equal(f.calls.filter(call => call.endsWith("/labels")).length, 2);
});

const CACHE_ARGS = ["search", "--space", SPACE.key, "--query", "-", "--limit", "5", "--format", "recall-cache-v1"];
function recallFrame(hint?: object): string {
  return JSON.stringify({ version: 1, query: QUERY, ...(hint && { hint }) });
}

test("recall gives no cache binding for a token without a lifetime or one that expires within 75 seconds", async t => {
  for (const expiresIn of [null, 70]) {
    const f = harness(t, { expiresIn });
    assert.equal(await f.run(CACHE_ARGS, recallFrame()), 0, f.errors.join("\n"));
    const result = JSON.parse(f.output.at(-1)!);
    assert.equal(result.status, "hit", String(expiresIn));
    assert.equal(Object.hasOwn(result, "cache"), false, String(expiresIn));
  }
});

test("recall refuses a query of more than 600 characters before any request", async t => {
  const f = harness(t);
  const args = ["search", "--space", SPACE.key, "--query", "-", "--format", "recall"];
  assert.equal(await f.run(args, "q".repeat(601)), 2);
  assert.deepEqual(f.output, ['{"status":"unavailable"}']);
  assert.deepEqual(f.calls, []);
  assert.notEqual(await f.run(args, "q".repeat(600)), 2);
  assert.ok(f.calls.length > 0);
});

test("recall expires at 600 seconds and rechecks labels without extending a hit", async t => {
  let clock = 2_000_000;
  const config: Parameters<typeof harness>[1] = { now: () => clock };
  const f = harness(t, config);
  assert.equal(await f.run(CACHE_ARGS, recallFrame()), 0);
  const binding = JSON.parse(f.output.at(-1)!).cache.binding;
  const hint = { binding, ids: [PAGE.id], truncated: false, createdAt: clock };
  config.label = "evidence-refuted";
  clock += 599_000;
  assert.equal(await f.run(CACHE_ARGS, recallFrame(hint)), 0);
  const second = JSON.parse(f.output.at(-1)!);
  assert.equal(second.cache.reused, true);
  assert.equal(second.hits[0].evidence, "evidence-refuted");
  clock += 1_000;
  assert.equal(await f.run(CACHE_ARGS, recallFrame(hint)), 0);
  assert.equal(JSON.parse(f.output.at(-1)!).cache.reused, false);
  assert.equal(await f.run(CACHE_ARGS, recallFrame({ ...hint, createdAt: clock + 1 })), 0);
  assert.equal(JSON.parse(f.output.at(-1)!).cache.reused, false);
  assert.equal(f.providerCalls().filter(call => call === "app-inference").length, 3);
});

test("recall misses when grant, principal, workspace or candidate content changes, and denies a revoked grant", async t => {
  const config: Parameters<typeof harness>[1] = {};
  const f = harness(t, config);
  assert.equal(await f.run(CACHE_ARGS, recallFrame()), 0);
  const original = JSON.parse(f.output.at(-1)!).cache.binding;
  const hint = { binding: original, ids: [PAGE.id], truncated: false, createdAt: Date.now() };
  const variants: Array<() => void> = [
    () => { config.token = "synthetic-other-grant"; },
    () => { delete config.token; config.principal = "synthetic-other-principal"; },
    () => {
      delete config.principal;
      Object.assign(f.context.env, { KHEREP_WORKSPACE: f.home });
    },
    () => { delete f.context.env.KHEREP_WORKSPACE; config.title = PAGE.title + " changed"; },
    () => {
      delete config.title;
      config.id = "11";
      fs.writeFileSync(path.join(f.home, "kherep", "confluence.json"), JSON.stringify({ spaceKey: SPACE.key, spaceId: config.id }));
    },
  ];
  for (const mutate of variants) {
    mutate();
    assert.equal(await f.run(CACHE_ARGS, recallFrame(hint)), 0);
    const result = JSON.parse(f.output.at(-1)!);
    assert.equal(result.cache.reused, false);
    assert.notEqual(result.cache.binding, original);
  }
  delete config.id;
  fs.writeFileSync(path.join(f.home, "kherep", "confluence.json"), JSON.stringify({ spaceKey: SPACE.key, spaceId: SPACE.id }));
  config.catalogDenied = true;
  const before = f.providerCalls().filter(call => call === "app-inference").length;
  assert.equal(await f.run(CACHE_ARGS, recallFrame(hint)), 2);
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { status: "unavailable" });
  assert.equal(f.providerCalls().filter(call => call === "app-inference").length, before);
  config.hidden = true;
  assert.equal(await f.run(CACHE_ARGS, recallFrame(hint)), 1);
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { status: "no match", count: 0, truncated: false, hits: [] });
});

test("a cache hint with unreadable current labels takes the normal ranking path", async t => {
  const config: Parameters<typeof harness>[1] = {};
  const f = harness(t, config);
  assert.equal(await f.run(CACHE_ARGS, recallFrame()), 0);
  const binding = JSON.parse(f.output.at(-1)!).cache.binding;
  config.labelDenied = true;
  assert.equal(await f.run(CACHE_ARGS, recallFrame({ binding, ids: [PAGE.id], truncated: false, createdAt: Date.now() })), 0);
  const result = JSON.parse(f.output.at(-1)!);
  assert.notEqual(result.cache?.reused, true);
  assert.equal(result.hits[0].evidence, "evidence UNKNOWN - labels not readable");
  assert.equal(f.providerCalls().filter(call => call === "app-inference").length, 2);
});

test("recall rejects invalid format, limit or direct cache query before reading or sending a request", async t => {
  const f = harness(t, {});
  const invalid = [
    ["search", "--space", SPACE.key, "--query", "-", "--format", "unsupported"],
    ["search", "--space", SPACE.key, "--query", "-", "--format", "recall", "--limit", "6"],
    [...ARGS, "--format", "recall-cache-v1"],
  ];
  for (const args of invalid) {
    const out: string[] = [];
    let reads = 0, ranks = 0;
    const result = await runCli(args, {
      ...f.context, semanticIO: f.semanticIO,
      log: line => out.push(line), logError: line => f.errors.push(line),
      readRecallQuery: async () => { reads++; return Buffer.from(recallFrame()); },
      semantic: async () => { ranks++; return assert.fail("unexpected synthetic ranking"); },
    });
    assert.equal(result, 2);
    assert.deepEqual(out, ['{"status":"unavailable"}']);
    assert.deepEqual([reads, ranks, f.calls, f.errors], [0, 0, [], []]);
  }
});

test("versioned recall rejects malformed and duplicate-key frames before any provider call", async t => {
  const f = harness(t);
  const invalids = [
    '{"version":1,"query":"a","query":"b"}',
    JSON.stringify({ version: 2, query: QUERY }),
    recallFrame({ binding: "1".repeat(64), ids: [PAGE.id, PAGE.id], truncated: false, createdAt: Date.now() }),
  ];
  for (const input of invalids) {
    assert.equal(await f.run(CACHE_ARGS, input), 2);
    assert.deepEqual(JSON.parse(f.output.at(-1)!), { status: "unavailable" });
  }
  assert.deepEqual(f.calls, []);
});

test("a positive ranking expires while the broker revalidates labels", async t => {
  let clock = 2_000_000;
  const config: Parameters<typeof harness>[1] = { now: () => clock };
  const f = harness(t, config);
  assert.equal(await f.run(CACHE_ARGS, recallFrame()), 0);
  const { binding } = JSON.parse(f.output.at(-1)!).cache;
  const hint = { binding, ids: [PAGE.id], truncated: false, createdAt: clock };
  clock += 599_999;
  config.onLabels = () => { clock++; };
  assert.equal(await f.run(CACHE_ARGS, recallFrame(hint)), 0);
  assert.equal(JSON.parse(f.output.at(-1)!).cache.reused, false);
  assert.equal(f.providerCalls().filter(call => call === "app-inference").length, 2);
});

test("the broker does not stamp a recall after its cache label read was denied", async t => {
  const config: Parameters<typeof harness>[1] = {};
  const f = harness(t, config);
  assert.equal(await f.run(CACHE_ARGS, recallFrame()), 0);
  const { binding } = JSON.parse(f.output.at(-1)!).cache;
  const hint = { binding, ids: [PAGE.id], truncated: false, createdAt: Date.now() };
  let labelChecks = 0;
  config.onLabels = () => { config.labelDenied = ++labelChecks === 1; };
  assert.equal(await f.run(CACHE_ARGS, recallFrame(hint)), 0);
  const result = JSON.parse(f.output.at(-1)!);
  assert.equal(result.hits[0].evidence, "evidence-confirmed");
  assert.equal(result.cache, undefined);
  assert.equal(labelChecks, 2);
});

test("a fresh ranking hint is not reused after its workspace moves", async t => {
  const now = 2_000_000;
  const f = harness(t, { now: () => now });
  const workspace = path.join(f.home, "workspace");
  fs.mkdirSync(workspace);
  Object.assign(f.context.env, { KHEREP_WORKSPACE: workspace });

  assert.equal(await f.run(CACHE_ARGS, recallFrame()), 0);
  const first = JSON.parse(f.output.at(-1)!);
  assert.equal(first.status, "hit");
  assert.equal(first.hits[0].id, PAGE.id);
  assert.match(first.cache.binding, /^[0-9a-f]{64}$/);
  const hint = { binding: first.cache.binding, ids: [PAGE.id], truncated: first.truncated, createdAt: now };

  assert.equal(await f.run(CACHE_ARGS, recallFrame(hint)), 0);
  assert.equal(JSON.parse(f.output.at(-1)!).cache.reused, true);
  const inferences = () => f.providerCalls().filter(call => call === "app-inference").length;
  const before = inferences();
  assert.equal(before, 1);

  fs.renameSync(workspace, path.join(f.home, "moved-workspace"));
  assert.equal(f.context.env.KHEREP_WORKSPACE, workspace);
  assert.equal(await f.run(CACHE_ARGS, recallFrame(hint)), 0);
  const after = JSON.parse(f.output.at(-1)!);
  assert.equal(after.status, "hit");
  assert.deepEqual(after.hits, first.hits);
  assert.equal(Object.hasOwn(after, "cache"), false);
  assert.equal(inferences(), before + 1);
  assert.equal(f.twgArgs.length, 0);
});
