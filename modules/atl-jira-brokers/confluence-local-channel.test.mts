// The local ranker channel's edges (issue #1028): malformed worker records, a
// hello that is garbage or carries no nonce, an over-long line, and every
// answer shape a worker may give to a ranking or a stop. Scripted workers on
// real local channels in temp directories; no model, no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { rankOnWorker, stopWorker } from "./confluence-local-client.mts";
import { call, Lines, MAX_LINE, newChannel, parse, prepareRunDir, readRecord, UNTRUSTED, workerFile } from "./confluence-local-channel.mts";
import { scriptedWorker, type WorkerAnswer } from "./local-ranker.fixture.mts";

function home(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-lc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A raw server that answers the client's hello with one fixed line.
async function rawServer(t: test.TestContext, dir: string, onConnection: (socket: net.Socket) => void): Promise<string> {
  await prepareRunDir(dir);
  const channel = newChannel(dir);
  const server = net.createServer((socket) => { socket.on("error", () => {}); onConnection(socket); });
  await new Promise<void>((resolve) => server.listen(channel, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return channel;
}

test("a channel name is a named pipe on Windows and a socket in the run directory elsewhere", () => {
  assert.match(newChannel("/h", "win32"), /^\\\\\.\\pipe\\kherep-local-ranker-[0-9a-f]{32}$/);
  assert.equal(path.dirname(newChannel("/h", "linux")), path.join("/h", "run"));
  assert.match(path.basename(newChannel("/h", "darwin")), /^w-[0-9a-f]{32}\.sock$/);
});

test("a worker record without a numeric pid, a channel or a 64-hex secret is no record", async (t) => {
  const dir = home(t);
  await prepareRunDir(dir);
  const good = { pid: 1, channel: "c", secret: "a".repeat(64), startedAt: 1, beat: 1 };
  for (const value of [{ ...good, pid: "1" }, { ...good, channel: 2 }, { ...good, secret: 3 }, { ...good, secret: "A".repeat(64) }]) {
    writeFileSync(workerFile(dir), JSON.stringify(value));
    assert.equal(await readRecord(dir), null, JSON.stringify(value));
  }
  writeFileSync(workerFile(dir), "{not json");
  assert.equal(await readRecord(dir), null);
  writeFileSync(workerFile(dir), JSON.stringify(good));
  assert.deepEqual(await readRecord(dir), good);
});

test("parse accepts only a JSON object", () => {
  for (const line of [null, "", "[1]", "null", "7", "\"x\"", "{"]) assert.equal(parse(line), null, String(line));
  assert.deepEqual(parse("{\"a\":1}"), { a: 1 });
});

test("a garbage hello is a silent worker; a hello without a nonce is an untrusted one", async (t) => {
  const dir = home(t);
  const record = (channel: string) => ({ pid: 1, channel, secret: "a".repeat(64), startedAt: 1, beat: 1 });
  const garbage = await rawServer(t, dir, (socket) => socket.once("data", () => socket.write("not json\n")));
  assert.equal(await call(record(garbage), { op: "ping" }, 2000), null);
  const noNonce = await rawServer(t, dir, (socket) => socket.once("data", () => socket.write(JSON.stringify({ nonce: 5, proof: "x" }) + "\n")));
  assert.equal(await call(record(noNonce), { op: "ping" }, 2000), "untrusted");
});

test("a line longer than the limit ends the connection and the reader sees its end", async (t) => {
  const dir = home(t);
  const seen = Promise.withResolvers<string | null>();
  const channel = await rawServer(t, dir, (socket) => { void new Lines(socket).next().then(seen.resolve); });
  const client = net.connect(channel);
  client.on("error", () => {});
  client.once("connect", () => client.write("x".repeat(MAX_LINE + 1)));
  assert.equal(await seen.promise, null);
  client.destroy();
});

test("a ranking: late, an error with and without a kind, invalid scores, silence, and sparse timings", async (t) => {
  const dir = home(t);
  const answers: Record<string, WorkerAnswer> = {
    late: { late: "while scoring" }, kind: { error: "load failed", kind: "load" }, plain: { error: "bad pair" },
    short: { scores: [1] }, text: { scores: [1, "2"] }, infinite: { scores: [1, null] }, scalar: { scores: 3 },
    sparse: { scores: [1.5, -2], device: "cpu" }, silent: null,
  };
  const worker = await scriptedWorker(dir, (request) => answers[String(request.query)] ?? null);
  t.after(worker.close);
  const rank = (query: string) => rankOnWorker({ record: worker.record, started: false, startMs: 0 }, query, ["p1", "p2"], "cpu", Date.now() + 5000);
  assert.deepEqual(await rank("late"), { late: "while scoring" });
  assert.deepEqual(await rank("kind"), { error: "load failed", kind: "load" });
  assert.deepEqual(await rank("plain"), { error: "bad pair", kind: "score" });
  for (const query of ["short", "text", "infinite", "scalar"]) {
    assert.deepEqual(await rank(query), { error: "the local ranker returned an invalid score", kind: "score" }, query);
  }
  assert.deepEqual(await rank("sparse"), { scores: [1.5, -2], device: "cpu", load_ms: 0, model_ms: 0 });
  assert.deepEqual(await rank("silent"), { error: "the local ranker worker did not answer", kind: "worker" });
});

test("a ranking on a worker that cannot prove the secret sends nothing and fails closed", async (t) => {
  const dir = home(t);
  const asked: unknown[] = [];
  const worker = await scriptedWorker(dir, (request) => { asked.push(request); return { scores: [1] }; }, { untrusted: true });
  t.after(worker.close);
  const answer = await rankOnWorker({ record: worker.record, started: false, startMs: 0 }, "q", ["p"], "cpu", Date.now() + 5000, Date.now);
  assert.deepEqual(answer, { error: UNTRUSTED, kind: "worker" });
  assert.deepEqual(asked, []);
});

test("stop: no record, a refusal and an untrusted peer are false; an acknowledged stop waits for the record to go", async (t) => {
  const dir = home(t);
  assert.equal(await stopWorker(dir), false, "no worker was running");
  const refusing = await scriptedWorker(dir, () => ({ ok: false }));
  t.after(refusing.close);
  await refusing.write();
  assert.equal(await stopWorker(dir), false);
  const untrusted = await scriptedWorker(dir, () => ({ ok: true }), { untrusted: true });
  t.after(untrusted.close);
  await untrusted.write();
  assert.equal(await stopWorker(dir), false);
  const stopping = await scriptedWorker(dir, (request) => {
    assert.equal(request.op, "stop");
    unlinkSync(workerFile(dir));
    return { ok: true };
  });
  t.after(stopping.close);
  await stopping.write();
  assert.equal(await stopWorker(dir), true);
  assert.equal(await readRecord(dir), null);
  // The record goes only after the model is released: the stop polls until a
  // record of another channel replaces it.
  const releasing = await scriptedWorker(dir, () => {
    setTimeout(() => writeFileSync(workerFile(dir), JSON.stringify({ ...releasing.record, channel: "replaced" })), 20);
    return { ok: true };
  });
  t.after(releasing.close);
  await releasing.write();
  assert.equal(await stopWorker(dir), true);
  assert.equal((await readRecord(dir))?.channel, "replaced");
});
