// The one resident local ranker of this host and user (issue #1028). It holds
// the loaded model and serves both runtimes' brokers over the local channel
// (confluence-local-channel.mts), one request at a time, with the same scorer
// and therefore the same scores as an in-process ranking. It hashes the files
// before every model load, switches device only on request (never inside one
// ranking), and exits after an idle period to free the GPU memory.
//
//   node confluence-local-worker.mts launch <home> <device>   start a detached worker, return at once
//   node confluence-local-worker.mts serve <home> <device>    the worker itself
// `launch` exists so the worker is no child of the broker: a hook that kills
// the broker's process tree at its deadline does not take the worker with it.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, readdir, unlink } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { hashFiles, modelDir, runtimeDir } from "./confluence-local-cache.mts";
import { Lines, newChannel, newSecret, parse, prepareRunDir, proof, proofMatches, readRecord, runDir, workerFile, writeRecord,
  type Request } from "./confluence-local-channel.mts";
import { LOCAL_PIN, type Device, type LocalManifest } from "./confluence-local-manifest.mts";
import { createScorer, firstLine, ScorerError, type CreateScorer, type Scorer } from "./confluence-local-scorer.mts";

export const IDLE_MS = 10 * 60_000;
export const LINGER_MS = 10_000; // a worker whose model cannot load answers with the reason, then exits

export interface WorkerOptions {
  home: string;
  device: Device;
  runtime?: string;
  models?: string;
  manifest?: LocalManifest;
  create?: CreateScorer;
  idleMs?: number;
  now?: () => number;
  onExit?: () => void;
}

export interface Worker { close: () => Promise<void>; crash: () => void }

type Answer = Record<string, unknown>;

export async function startWorker(o: WorkerOptions): Promise<Worker> {
  const manifest = o.manifest ?? LOCAL_PIN;
  const models = o.models ?? modelDir(o.home, manifest);
  const runtime = o.runtime ?? runtimeDir(o.home, manifest);
  const create = o.create ?? createScorer;
  const now = o.now ?? Date.now;
  const idleMs = o.idleMs ?? IDLE_MS;
  const channel = newChannel(o.home);
  const secret = newSecret();
  let scorer: Scorer | undefined;
  let device: Device | undefined;
  let failure: { error: string; kind: string; device: Device } | undefined;
  let loadedAt = 0;
  let lastLoadMs = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let closed = false;
  let idle: NodeJS.Timeout | undefined;
  let heart: NodeJS.Timeout | undefined;

  async function load(wanted: Device): Promise<void> {
    const started = now();
    if (scorer) await scorer.release();
    scorer = undefined;
    device = undefined;
    failure = undefined;
    const hashed = await hashFiles(models, manifest);
    if (hashed) failure = { ...hashed, kind: "pin", device: wanted };
    else {
      try {
        scorer = await create({ runtime, models, device: wanted });
        device = wanted;
      } catch (error) {
        failure = { ...(error instanceof ScorerError ? { error: error.message, kind: error.kind } : { error: firstLine(error), kind: "load" }), device: wanted };
      }
    }
    lastLoadMs = now() - started;
    loadedAt = now();
    // A file that fails its pin cannot load on any device: answer, then go.
    if (failure && failure.kind !== "ep-init" && failure.kind !== "oom") rearm(LINGER_MS);
  }

  async function rank(request: Extract<Request, { op: "rank" }>, received: number): Promise<Answer> {
    if (now() >= request.deadlineAt) return { late: "before ranking" };
    // load_ms: the load this request waited for or caused, 0 for a warm model.
    let loadMs = loadedAt > received ? lastLoadMs : 0;
    // A device that just failed to load is not retried within the same request flow.
    if (failure && failure.device === request.device) return { error: failure.error, kind: failure.kind };
    if (device !== request.device || !scorer) {
      await load(request.device as Device);
      loadMs = lastLoadMs;
    }
    if (failure || !scorer) return failure ? { error: failure.error, kind: failure.kind } : { error: "the local ranker could not load", kind: "load" };
    const started = now();
    const scores: number[] = [];
    for (const passage of request.passages) {
      if (now() >= request.deadlineAt) return { late: `after ${scores.length} of ${request.passages.length} candidates` };
      try {
        scores.push(await scorer.score(request.query, passage));
      } catch (error) {
        return error instanceof ScorerError ? { error: error.message, kind: error.kind } : { error: firstLine(error), kind: "score" };
      }
    }
    return { scores, device, load_ms: loadMs, model_ms: now() - started };
  }

  function rearm(ms = idleMs): void {
    clearTimeout(idle);
    idle = setTimeout(() => { if (pending) rearm(ms); else void shutdown(true); }, ms);
    idle.unref?.();
  }

  const reply = (socket: net.Socket, value: Answer) => socket.end(JSON.stringify(value) + "\n");

  // Handshake first (confluence-local-channel.mts): nothing is read as a
  // request before the client proved the secret.
  const server = net.createServer(async (socket) => {
    socket.on("error", () => {});
    // An unauthenticated connection gets 10 s to finish the handshake.
    socket.setTimeout(10_000, () => socket.destroy());
    const lines = new Lines(socket);
    const clientNonce = parse(await lines.next())?.hello;
    if (typeof clientNonce !== "string" || !/^[0-9a-f]{64}$/.test(clientNonce)) return void socket.destroy();
    const workerNonce = randomBytes(32).toString("hex");
    socket.write(JSON.stringify({ nonce: workerNonce, proof: proof(secret, "worker", clientNonce, workerNonce) }) + "\n");
    const message = parse(await lines.next());
    if (!message || !proofMatches(message.proof, proof(secret, "client", clientNonce, workerNonce))) return void reply(socket, { error: "refused", kind: "refused" });
    socket.setTimeout(0); // authenticated: a queued ranking may wait longer than the handshake
    const request = message.request as Request | undefined;
    if (request?.op === "ping") return void reply(socket, { ok: true, pid: process.pid, device: device ?? null });
    // stop: the tools that load the model themselves end the worker first; queued rankings finish.
    if (request?.op === "stop") {
      reply(socket, { ok: true });
      return void queue.then(() => shutdown(true));
    }
    if (request?.op !== "rank" || !Array.isArray(request.passages)) return void reply(socket, { error: "unknown request", kind: "protocol" });
    const received = now();
    pending++;
    const turn = queue.then(() => rank(request, received));
    queue = turn.catch(() => {});
    const answer = await turn.catch((error: unknown) => ({ error: firstLine(error), kind: "score" }));
    pending--;
    if (!failure) rearm();
    reply(socket, answer);
  });

  async function shutdown(exit: boolean): Promise<void> {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    clearInterval(heart);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await scorer?.release();
    const record = await readRecord(o.home);
    if (record?.pid === process.pid && record.channel === channel) await unlink(workerFile(o.home)).catch(() => {});
    if (process.platform !== "win32") await unlink(channel).catch(() => {});
    if (exit) (o.onExit ?? (() => process.exit(0)))();
  }

  await prepareRunDir(o.home);
  // The starter found no live worker under the lock: sockets of earlier ones are stale.
  if (process.platform !== "win32") {
    for (const name of await readdir(runDir(o.home))) if (/^w-[0-9a-f]{32}\.sock$/.test(name)) await unlink(path.join(runDir(o.home), name)).catch(() => {});
  }
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(channel, () => resolve()));
  if (process.platform !== "win32") await chmod(channel, 0o600);
  const startedAt = now();
  const beat = () => writeRecord(o.home, { pid: process.pid, channel, secret, startedAt, beat: now() });
  await beat();
  // A worker whose record now names another worker was replaced: it ends itself
  // rather than overwrite its successor's channel and secret.
  heart = setInterval(() => {
    void readRecord(o.home).then((record) => (record && (record.pid !== process.pid || record.channel !== channel) ? shutdown(true) : beat()))
      .catch(() => {});
  }, 5_000);
  heart.unref?.();
  rearm();
  queue = load(o.device).catch(() => {});
  return {
    close: () => shutdown(false),
    // A crash for tests: the channel stops answering and nothing is cleaned up.
    crash: () => { closed = true; clearTimeout(idle); clearInterval(heart); server.close(); },
  };
}

// Starts a detached worker through a short-lived launcher and returns its pid.
export function launchWorker(home: string, device: Device): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [import.meta.filename, "launch", home, device], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", () => (/^\d+$/.test(out.trim()) ? resolve(Number(out.trim())) : reject(new Error("the local ranker worker did not start"))));
  });
}

async function main([mode, home, device]: string[]): Promise<void> {
  if (!home || (device !== "dml" && device !== "coreml" && device !== "cpu")) process.exit(2);
  if (mode === "launch") {
    // The long-lived worker holds no workspace directory open and inherits no credential variable.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/CRED|TOKEN|SECRET|PASS|API_?KEY/i.test(name)));
    const worker = spawn(process.execPath, [import.meta.filename, "serve", home, device], { detached: true, stdio: "ignore", windowsHide: true, cwd: os.homedir(), env });
    worker.unref();
    process.stdout.write(String(worker.pid ?? ""));
    return;
  }
  if (mode !== "serve") process.exit(2);
  const idle = Number(process.env.KHEREP_LOCAL_WORKER_IDLE_MS);
  await startWorker({ home, device, idleMs: Number.isInteger(idle) && idle > 0 ? idle : IDLE_MS });
}

// Only on a direct call. A script path that does not exist (an import from
// `node -e` with extra arguments) must leave the module a library, not throw.
function isMainModule(): boolean {
  const entry = process.argv[1] || "";
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href
      || import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main(process.argv.slice(2)).catch(() => process.exit(1));
}
