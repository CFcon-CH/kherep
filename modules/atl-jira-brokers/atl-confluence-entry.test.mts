// The Codex Confluence broker's entry edges: the context defaults, the guard
// that keeps an import from running the CLI, and the bounded recall query read
// from stdin. Children get a small environment allowlist (plus the coverage
// directory when one is set) and no Atlassian binding, so nothing can reach a
// site; the injected fetch refuses any request.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { runCli } from "./atl-confluence.mts";

const URL_OF_BROKER = pathToFileURL(path.join(import.meta.dirname, "atl-confluence.mts")).href;
const ENV = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR", "NODE_V8_COVERAGE"]
  .filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]!]));

function child(script: string, argv: string[] = [], input = "") {
  return spawnSync(process.execPath, ["--input-type=module", "-e", script, ...argv], { encoding: "utf8", timeout: 30_000, env: ENV, input });
}

test("help works with only a log injected; every other context member has its default", async () => {
  const lines: string[] = [];
  assert.equal(await runCli(["help"], { log: (line) => lines.push(line), env: {} }), 0);
  assert.ok(lines.some((line) => line.includes("selftest")));
});

test("imported without a script path, or with one that does not exist, the broker stays a library", () => {
  for (const argv of [[], [path.join(os.tmpdir(), `kherep-absent-${process.pid}`, "entry.mts")]]) {
    const run = child(`await import(${JSON.stringify(URL_OF_BROKER)}); process.stdout.write("library");`, argv);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "library", JSON.stringify(argv));
  }
});

test("without injected output, clock or error log the broker writes to this process's own streams", () => {
  // A synthetic site answers through the injected fetch: token, tenant, one page body.
  const script = `import { runCli } from ${JSON.stringify(URL_OF_BROKER)};
const answer = (json) => new Response(JSON.stringify(json));
const fetch = async (url) => url === "https://auth.atlassian.com/oauth/token" ? answer({ access_token: "synthetic", expires_in: 3600 })
  : url.endsWith("/_edge/tenant_info") ? answer({ cloudId: "synthetic-cloud" })
  : url.endsWith("/wiki/api/v2/pages/5?body-format=storage") ? answer({ id: "5", body: { storage: { value: "<p>synthetic body</p>" } } })
  : Promise.reject(new Error("unexpected synthetic request"));
const injected = { env: { KHEREP_ATL_SITE: "https://synthetic.example.com", KHEREP_ATL_CRED_FILE_CODEX: "/synthetic-binding" },
  readFile: async () => "client_id: synthetic\\nclient_secret: synthetic", fetch, log: () => {} };
const body = await runCli(["get", "--id", "5", "--body-only"], injected);
const usage = await runCli(["nonsense"], injected);
process.exitCode = body * 10 + usage;`;
  const run = child(script);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, "<p>synthetic body</p>");
  assert.match(run.stderr, /^Usage: create \| update/m);
});

// The recall entry reads its query from stdin when --query is "-".
const RECALL = `import { runCli } from ${JSON.stringify(URL_OF_BROKER)};
const out = [], err = [];
let requests = 0, searches = 0;
const code = await runCli(["search", "--space", "SYN", "--query", "-", "--format", process.argv[1] ?? "recall"], {
  env: {}, log: (line) => out.push(line), logError: (line) => err.push(line),
  fetch: async () => { requests++; throw new Error("no request is expected"); },
  semantic: async () => { searches++; throw new Error("no search is expected"); },
});
process.stdout.write(JSON.stringify({ code, out, err, requests, searches }));`;

test("a recall query over its byte limit on stdin is refused as unavailable", () => {
  const run = child(RECALL, [], "q".repeat(2401));
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout) as { code: number; out: string[]; requests: number; searches: number };
  assert.deepEqual([result.code, result.out, result.requests, result.searches], [2, ['{"status":"unavailable"}'], 0, 0]);
});

test("a cache recall request over 4096 bytes is refused on real stdin before any broker work", () => {
  const run = child(RECALL, ["recall-cache-v1"], "q".repeat(4097));
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    code: 2, out: ['{"status":"unavailable"}'], err: [], requests: 0, searches: 0,
  });
});

test("a recall query within its limit is read from stdin and the run stops before any request without bindings", () => {
  const run = child(RECALL, [], "synthetic recall question");
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout) as { code: number; out: string[]; err: string[]; requests: number; searches: number };
  assert.equal(result.code, 2);
  assert.deepEqual(result.out, ['{"status":"unavailable"}']);
  assert.deepEqual([result.requests, result.searches], [0, 0]);
  assert.doesNotMatch(JSON.stringify(result), /no request is expected|no search is expected/);
});
