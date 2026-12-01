// Tests for the one resident local ranker per host and user (issue #1028):
// two runtimes share one worker, a second starter reuses it, idle shutdown,
// crash replacement, the mutual handshake refuses a foreign peer either way,
// a squatting server receives no query or passage, and a real detached worker
// process. Fake scorer, fake model files, synthetic text.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { connectWorker, rankOnWorker } from "./confluence-local-client.mts";
import { call, Lines, newChannel, newSecret, parse, prepareRunDir, readRecord, runDir, UNTRUSTED, writeRecord } from "./confluence-local-channel.mts";
import { launchWorker } from "./confluence-local-worker.mts";
import { semanticSearch, type SemanticDeps } from "./confluence-semantic.mts";
import { fakeCache, fakeScorer, inProcessWorkers } from "./local-ranker.fixture.mts";
import { PAGES, recordingSession } from "./semantic-model.fixture.mts";

const QUERY = "credential nightly job rotation";
const TITLE = (id: string) => PAGES.byId.get(id)!.title;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
  assert.ok("record" in a && "record" in b);
  assert.deepEqual([a.started, b.started].sort(), [false, true]);
  assert.equal(h.workers.launches.length, 1);
  const answer = await rankOnWorker(a, "q", [TITLE("2"), TITLE("3")], "cpu", deadline);
  assert.deepEqual("scores" in answer && answer.scores, [1.5, 4.2], "the in-process scorer's scores, unchanged");
});

test("an idle worker exits and frees the model; the next search starts a new one on a new channel", async (t) => {
  const h = host(t, { idleMs: 150 });
  await h.search("claude-code");
  const first = await readRecord(h.cache.home);
  await pause(600);
  assert.equal(h.workers.exits(), 1);
  assert.equal(h.scorer.released(), 1, "the model was released");
  assert.equal(await readRecord(h.cache.home), null, "the worker removed its record");
  assert.equal((await h.search("codex")).error, undefined);
  assert.equal(h.workers.launches.length, 2);
  const second = await readRecord(h.cache.home);
  assert.notEqual(second?.channel, first?.channel, "each start picks a new channel name");
  assert.notEqual(second?.secret, first?.secret, "and a new secret");
});

test("a crashed worker is detected by its ping and replaced under the lock; a recently alive pid is ended first", async (t) => {
  const killed: number[] = [];
  const h = host(t, { kill: (pid) => killed.push(pid) });
  await h.search("claude-code");
  const record = (await readRecord(h.cache.home))!;
  h.workers.workers[0]!.crash();
  await writeRecord(h.cache.home, { ...record, pid: 424242, beat: Date.now() });
  const result = await h.search("codex");
  assert.equal(result.error, undefined);
  assert.deepEqual(result.items?.map((item) => item.id), ["3", "2"]);
  assert.equal(h.workers.launches.length, 2);
  assert.deepEqual(killed, [424242]);
  assert.match(h.traces.at(-1)!, /\tworker=started\t/);
});

test("the handshake refuses a client without the secret and a worker without the secret", async (t) => {
  const h = host(t);
  await h.search("claude-code");
  const record = (await readRecord(h.cache.home))!;
  assert.equal(await call({ ...record, secret: newSecret() }, { op: "ping" }, 2000), "untrusted", "a client never trusts a peer that lacks the secret");
  // A raw client completes the hello but cannot prove the secret: refused before its request is read.
  const scoredBefore = h.scorer.scored.length;
  const refused = await new Promise<Record<string, unknown> | null>((resolve) => {
    const socket = net.connect(record.channel);
    const lines = new Lines(socket);
    socket.once("connect", async () => {
      socket.write(JSON.stringify({ hello: "a".repeat(64) }) + "\n");
      await lines.next();
      socket.write(JSON.stringify({ proof: "b".repeat(64), request: { op: "rank", query: "q", passages: ["p"], device: "dml", deadlineAt: Date.now() + 5000 } }) + "\n");
      resolve(parse(await lines.next()));
      socket.destroy();
    });
  });
  assert.deepEqual(refused, { error: "refused", kind: "refused" });
  assert.equal(h.scorer.scored.length, scoredBefore, "nothing was ranked for the refused peer");
  assert.equal((await call(record, { op: "ping" }, 2000) as Record<string, unknown>).ok, true);
  if (process.platform === "win32") {
    assert.match(record.channel, /^\\\\\.\\pipe\\kherep-local-ranker-[0-9a-f]{32}$/);
    const acl = execFileSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe"), [runDir(h.cache.home)], { encoding: "utf8" });
    assert.doesNotMatch(acl, /\(I\)|Everyone|BUILTIN\\Users|Authenticated Users/i, "the run directory carries only the current user's entry");
  } else {
    assert.equal(statSync(record.channel).mode & 0o777, 0o600);
    assert.equal(statSync(runDir(h.cache.home)).mode & 0o777, 0o700);
  }
});

test("a peer that drops or garbles the handshake does not end the worker", async (t) => {
  const h = host(t);
  await h.search("claude-code");
  const record = (await readRecord(h.cache.home))!;
  const pidBefore = (await call(record, { op: "ping" }, 2000) as Record<string, unknown>).pid;
  const abuse = (act: (socket: net.Socket, lines: Lines) => Promise<void>) => new Promise<void>((resolve) => {
    const socket = net.connect(record.channel);
    socket.on("error", () => {});
    socket.once("close", () => resolve());
    socket.once("connect", () => { void act(socket, new Lines(socket)); });
  });
  await abuse(async (socket) => { socket.destroy(); });
  await abuse(async (socket, lines) => { socket.write(JSON.stringify({ hello: "a".repeat(64) }) + "\n"); await lines.next(); socket.destroy(); });
  await abuse(async (socket) => { socket.write("not json\n"); });
  await pause(100);
  const after = await call(record, { op: "ping" }, 2000) as Record<string, unknown>;
  assert.equal(after.ok, true);
  assert.equal(after.pid, pidBefore);
  assert.equal(h.workers.exits(), 0);
});

test("a squatting server that lacks the secret receives no query and no passage, and the search fails closed", async (t) => {
  const h = host(t);
  await prepareRunDir(h.cache.home);
  const channel = newChannel(h.cache.home);
  const received: string[] = [];
  const squatter = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk.toString("utf8"));
      socket.write(JSON.stringify({ nonce: "c".repeat(64), proof: "d".repeat(64) }) + "\n");
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => squatter.listen(channel, resolve));
  t.after(() => new Promise<void>((resolve) => squatter.close(() => resolve())));
  await writeRecord(h.cache.home, { pid: process.pid, channel, secret: newSecret(), startedAt: Date.now(), beat: Date.now() });
  const result = await h.search("codex");
  assert.equal(result.error, `semantic search did not run: ${UNTRUSTED}`);
  assert.deepEqual(h.workers.launches, [], "no worker is started beside an untrusted peer");
  const seen = received.join("");
  assert.match(seen, /^\{"hello":"[0-9a-f]{64}"\}\n$/, "only the client nonce crossed");
  for (const secretText of [QUERY, TITLE("2"), TITLE("3"), "credential"]) assert.equal(seen.includes(secretText), false);
});

test("a real detached worker process serves its channel, reports a file that fails its pin, and exits", { timeout: 60_000 }, async (t) => {
  const cache = fakeCache();
  const pid = await launchWorker(cache.home, "cpu");
  t.after(async () => {
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0); await pause(100); } catch { break; }
    }
    cache.remove();
  });
  assert.ok(pid > 0);
  let ping: Record<string, unknown> | null | "untrusted" = null;
  for (let i = 0; i < 100 && (ping === null || ping === "untrusted"); i++) {
    const record = await readRecord(cache.home);
    ping = record ? await call(record, { op: "ping" }, 500) : null;
    if (ping === null) await pause(100);
  }
  assert.ok(ping && ping !== "untrusted" && ping.ok === true);
  assert.equal(ping.pid, pid, "the worker is the launched process, not the launcher");
  const record = (await readRecord(cache.home))!;
  // The fake files do not match the real pin, so the worker answers with the reason.
  const answer = await call(record, { op: "rank", query: "q", passages: ["p"], device: "cpu", deadlineAt: Date.now() + 10_000 }, 20_000);
  assert.deepEqual(answer, { error: "the local ranker file model.onnx is missing or does not match its pin", kind: "pin" });
  let gone = false;
  for (let i = 0; i < 300 && !gone; i++) {
    gone = (await call(record, { op: "ping" }, 200)) === null;
    if (!gone) await pause(100);
  }
  assert.equal(gone, true, "a worker whose model cannot load exits after its linger time");
});

test("imported with a script path that does not exist, the worker module stays a library", () => {
  // A broker imported from `node -e` with extra arguments loads this module too.
  const url = pathToFileURL(path.join(import.meta.dirname, "confluence-local-worker.mts")).href;
  for (const argv of [[], [path.join(os.tmpdir(), `kherep-absent-${process.pid}`, "entry.mts")]]) {
    const proc = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)});`, ...argv], { encoding: "utf8", timeout: 20_000 });
    assert.equal(proc.status, 0);
    assert.equal(proc.stdout, "");
  }
});
