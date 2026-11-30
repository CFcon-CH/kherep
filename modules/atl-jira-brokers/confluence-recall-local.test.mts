// Issue #1028: the Codex machine format (`search --format recall`) accepts the
// `local` backend end to end through the real Codex entry: one local ranking
// line from the backend, one summary line from the CLI, the JSON record on
// stdout. Synthetic site, fake model files, fake scorer.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { LOCAL_RANKING, RECALL_SUMMARY } from "../../codex/hooks/kb-recall-evidence.mts";
import { runCli } from "./atl-confluence.mts";
import type { ConfluenceContext } from "./confluence-session.mts";
import { fakeCache, fakeScorer, inProcessWorkers } from "./local-ranker.fixture.mts";

const SITE = "https://wiki.example.invalid";
const SPACE = { id: "10", key: "SYNTH", name: "Synthetic" };
const PAGE = { id: "21", title: "Synthetic violet flowers", spaceId: SPACE.id };
const CRED = "KHEREP_ATL_CRED_FILE_CODEX";

test("Codex recall format accepts backend=local and traces one ranking line plus the summary", async (t) => {
  const cache = fakeCache();
  t.after(cache.remove);
  fs.mkdirSync(path.join(cache.home, "kherep"));
  fs.writeFileSync(path.join(cache.home, "kherep", "confluence.json"), JSON.stringify({ spaceKey: SPACE.key, spaceId: SPACE.id }));
  const routes: string[] = [];
  const context: ConfluenceContext = {
    env: { CODEX_HOME: cache.home, [CRED]: "synthetic-binding", KHEREP_ATL_SITE: SITE, KHEREP_SEMANTIC_BACKEND: "local" },
    credEnv: CRED, session: {}, now: Date.now, readFile: async () => "client_id: synthetic\nclient_secret: synthetic",
    fetch: async (url) => {
      const route = new URL(url).pathname;
      routes.push(route);
      const json = route === "/oauth/token" ? { access_token: "atlassian-synthetic", expires_in: 3600 }
        : url === SITE + "/_edge/tenant_info" ? { cloudId: "synthetic" }
        : route.endsWith("/spaces") ? { results: [SPACE] }
        : /\/spaces\/\d+\/pages$/.test(route) ? { results: [PAGE] }
        : route.endsWith("/search") ? { results: [{ content: { id: PAGE.id, title: PAGE.title }, excerpt: "Synthetic frost." }] }
        : route.endsWith("/labels") ? { results: [{ name: "evidence-confirmed" }] }
        : assert.fail("unexpected synthetic Atlassian request");
      return Response.json(json);
    },
  };
  const scorer = fakeScorer();
  const workers = inProcessWorkers(cache.manifest, scorer.create);
  t.after(workers.closeAll);
  const output: string[] = [];
  const errors: string[] = [];
  const semanticIO = { platform: "win32", trace: (line: string) => errors.push(line),
    localRanker: { manifest: cache.manifest, home: cache.home, arch: "x64", worker: { launch: workers.launch }, freemem: () => 16 * 1024 ** 3,
      start: Date.now() } };
  const code = await runCli(["search", "--space", SPACE.key, "--query", "synthetic violet flowers", "--format", "recall"],
    { ...context, semanticIO, log: (line) => output.push(line), logError: (line) => errors.push(line) });
  assert.equal(code, 0, errors.join("\n"));
  assert.equal(errors.length, 2);
  assert.match(errors[0]!, LOCAL_RANKING);
  assert.deepEqual(RECALL_SUMMARY.exec(errors[1]!)?.slice(1), ["local", "hit"]);
  assert.deepEqual(JSON.parse(output[0]!), { status: "hit", count: 1, truncated: false,
    hits: [{ id: "21", title: PAGE.title, evidence: "evidence-confirmed", url: `${SITE}/wiki/spaces/SYNTH/pages/21` }] });
  assert.deepEqual(scorer.loads, ["dml"]);
});
