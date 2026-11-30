// Tests for the one resident local ranker per host and user (issue #1028):
// two runtimes share one worker, a second starter reuses it, idle shutdown,
// crash replacement, the channel refuses a foreign caller, and a real detached
// worker process. Fake scorer, fake model files, synthetic text.
import assert from "node:assert/strict";
import { statSync, writeFileSync } from "node:fs";
import test from "node:test";

import { connectWorker, rankOnWorker } from "./confluence-local-client.mts";
import { call, channelOf, newToken, readToken, runDir, workerFile } from "./confluence-local-channel.mts";
import { launchWorker } from "./confluence-local-worker.mts";
import { semanticSearch, type SemanticDeps } from "./confluence-semantic.mts";
import { fakeCache, fakeScorer, inProcessWorkers } from "./local-ranker.fixture.mts";
import { PAGES, recordingSession } from "./semantic-model.fixture.mts";

const QUERY = "credential nightly job rotation";
const TITLE = (id: string) => PAGES.byId.get(id)!.title;

function host(t: test.TestContext, options: { idleMs?: number; kill?: (pid: number) => void } = {}) {
  const cache = fakeCache();
  const scorer = fakeScorer({ [TITLE("3")]: 4.2, [TITLE("2")]: 1.5 });
  const workers = inProcessWorkers(cache.manifest, scorer.create, { idleMs: options.idleMs });
  t.after(async () => { await workers.closeAll(); cache.remove(); });
  const traces: string[] = [];
  const search = (runtime: "claude-code" | "codex") => semanticSearch(QUERY, 3, {
    env: { KHEREP_SEMANTIC_BACKEND: "local" }, platform: "win32", runtime, trace: (line) => traces.push(line),
    pool: { session: recordingSession().session, spaceKey: "KB", spaceId: "10", pages: PAGES },
    localRanker: { manifest: cache.manifest, home: cache.home, arch: "x64", freemem: () => 16 * 1024 ** 3, start: Date.now(),
      worker: { launch: workers.launch, kill: options.kill, alive: () => true } },
  } as SemanticDeps);
  return { cache, scorer, workers, traces, search };
}

test("a Claude and a Codex broker at once get correct rankings from one worker; the second reuses it", async (t) => {
  const h = host(t);
  const [claude, codex] = await Promise.all([h.search("claude-code"), h.search("codex")]);
  for (const result of [claude, codex]) {
    assert.equal(result.backend, "local");
    assert.equal(result.error, undefined);
    assert.deepEqual(result.items?.map((item) => item.id), ["3", "2"]);
  }
  assert.deepEqual(h.workers.launches, ["dml"], "exactly one worker started");
  assert.deepEqual(h.scorer.loads, ["dml"], "one model load serves both");
  assert.deepEqual(h.traces.map((line) => /\tworker=(\w+)\t/.exec(line)?.[1]).sort(), ["reused", "started"]);
  assert.match(h.traces.find((line) => line.includes("worker=reused"))!, /\tload_ms=0\t/);
});

test("a second starter waits for the lock and does not start a second worker", async (t) => {
  const h = host(t);
  const deadline = Date.now() + 10_000;
  const [a, b] = await Promise.all([connectWorker(h.cache.home, "cpu", deadline, { launch: h.workers.launch }),
    connectWorker(h.cache.home, "cpu", deadline, { launch: h.workers.launch })]);
  assert.ok("token" in a && "token" in b);
  assert.deepEqual([a.started, b.started].sort(), [false, true]);
  assert.equal(h.workers.launches.length, 1);
  const answer = await rankOnWorker(a, "q", [TITLE("2"), TITLE("3")], "cpu", deadline);
  assert.deepEqual("scores" in answer && answer.scores, [1.5, 4.2], "the in-process scorer's scores, unchanged");
});

test("an idle worker exits and frees the model; the next search starts a new one", async (t) => {
  const h = host(t, { idleMs: 150 });
  await h.search("claude-code");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(h.workers.exits(), 1);
  assert.equal(h.scorer.released(), 1, "the model was released");
  assert.equal(await call(channelOf(h.cache.home), { token: await readToken(h.cache.home), op: "ping" }, 500), null);
  assert.equal((await h.search("codex")).error, undefined);
  assert.equal(h.workers.launches.length, 2);
});

test("a crashed worker is detected by its ping and replaced under the lock; a recently alive pid is ended first", async (t) => {
  const killed: number[] = [];
  const h = host(t, { kill: (pid) => killed.push(pid) });
  await h.search("claude-code");
  h.workers.workers[0]!.crash();
  writeFileSync(workerFile(h.cache.home), JSON.stringify({ pid: 424242, channel: "x", startedAt: Date.now(), beat: Date.now() }));
  const result = await h.search("codex");
  assert.equal(result.error, undefined);
  assert.deepEqual(result.items?.map((item) => item.id), ["3", "2"]);
  assert.equal(h.workers.launches.length, 2);
  assert.deepEqual(killed, [424242]);
  assert.match(h.traces.at(-1)!, /\tworker=started\t/);
});

test("the channel refuses a caller without this user's token; on POSIX the socket is 0600 in a 0700 directory", async (t) => {
  const h = host(t);
  await h.search("claude-code");
  const channel = channelOf(h.cache.home);
  assert.deepEqual(await call(channel, { token: "0".repeat(64), op: "ping" }, 2000), { error: "refused", kind: "refused" });
  assert.deepEqual(await call(channel, { token: "", op: "ping" }, 2000), { error: "refused", kind: "refused" });
  assert.equal((await call(channel, { token: await readToken(h.cache.home), op: "ping" }, 2000))?.ok, true);
  if (process.platform === "win32") {
    assert.match(channel, /^\\\\\.\\pipe\\kherep-local-ranker-[0-9a-f]{16}$/);
  } else {
    assert.equal(statSync(channel).mode & 0o777, 0o600);
    assert.equal(statSync(runDir(h.cache.home)).mode & 0o777, 0o700);
  }
  assert.equal(statSync(runDir(h.cache.home)).isDirectory(), true);
});

test("a real detached worker process serves the channel, reports a file that fails its pin, and exits", { timeout: 40_000 }, async (t) => {
  const cache = fakeCache();
  t.after(cache.remove);
  const token = await newToken(cache.home);
  const pid = await launchWorker(cache.home, "cpu");
  assert.ok(pid > 0);
  const channel = channelOf(cache.home);
  let ping: Record<string, unknown> | null = null;
  for (let i = 0; i < 100 && !ping; i++) {
    ping = await call(channel, { token, op: "ping" }, 500);
    if (!ping) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ping?.ok, true);
  assert.equal(ping?.pid, pid, "the worker is the launched process, not the launcher");
  // The fake files do not match the real pin, so the worker answers with the reason.
  const answer = await call(channel, { token, op: "rank", query: "q", passages: ["p"], device: "cpu", deadlineAt: Date.now() + 10_000 }, 20_000);
  assert.deepEqual(answer, { error: "the local ranker file model.onnx is missing or does not match its pin", kind: "pin" });
  let gone = false;
  for (let i = 0; i < 300 && !gone; i++) {
    gone = (await call(channel, { token, op: "ping" }, 200)) === null;
    if (!gone) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(gone, true, "a worker whose model cannot load exits after its linger time");
});
