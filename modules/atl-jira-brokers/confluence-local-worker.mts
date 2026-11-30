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
import { realpathSync } from "node:fs";
import { chmod, readFile, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { pathToFileURL } from "node:url";

import { hashFiles, modelDir, runtimeDir } from "./confluence-local-cache.mts";
import { channelOf, readLine, readToken, tokenMatches, workerFile, type Request } from "./confluence-local-channel.mts";
import { LOCAL_PIN, type Device, type LocalManifest } from "./confluence-local-manifest.mts";
import { createScorer, firstLine, ScorerError, type CreateScorer, type Scorer } from "./confluence-local-scorer.mts";

export const IDLE_MS = 10 * 60_000;
export const LINGER_MS = 10_000; // a worker whose model cannot load answers with the reason, then exits

export interface WorkerOptions {
  home: string;
  channel: string;
  token: string;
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

  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    readLine(socket).then(async (line) => {
      let request: Request;
      try {
        request = JSON.parse(line) as Request;
      } catch {
        return socket.end(JSON.stringify({ error: "unreadable request", kind: "protocol" }) + "\n");
      }
      if (!tokenMatches(request?.token, o.token)) return socket.end(JSON.stringify({ error: "refused", kind: "refused" }) + "\n");
      if (request.op === "ping") return socket.end(JSON.stringify({ ok: true, pid: process.pid, device: device ?? null }) + "\n");
      // stop: the tools that load the model themselves end the worker first; queued rankings finish.
      if (request.op === "stop") {
        socket.end(JSON.stringify({ ok: true }) + "\n");
        return void queue.then(() => shutdown(true));
      }
      if (request.op !== "rank" || !Array.isArray(request.passages)) return socket.end(JSON.stringify({ error: "unknown request", kind: "protocol" }) + "\n");
      const received = now();
      pending++;
      const turn = queue.then(() => rank(request as Extract<Request, { op: "rank" }>, received));
      queue = turn.catch(() => {});
      const answer = await turn.catch((error: unknown) => ({ error: firstLine(error), kind: "score" }));
      pending--;
      if (!failure) rearm();
      socket.end(JSON.stringify(answer) + "\n");
    }, () => socket.destroy());
  });

  async function shutdown(exit: boolean): Promise<void> {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    clearInterval(heart);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await scorer?.release();
    const record = await readFile(workerFile(o.home), "utf8").catch(() => "");
    if (record.includes(`"pid":${process.pid},`) && record.includes(`"channel":${JSON.stringify(o.channel)}`)) await unlink(workerFile(o.home)).catch(() => {});
    if (process.platform !== "win32") await unlink(o.channel).catch(() => {});
    if (exit) (o.onExit ?? (() => process.exit(0)))();
  }

  if (process.platform !== "win32") await unlink(o.channel).catch(() => {});
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(o.channel, () => resolve()));
  if (process.platform !== "win32") await chmod(o.channel, 0o600);
  const startedAt = now();
  const beat = () => writeFile(workerFile(o.home), JSON.stringify({ pid: process.pid, channel: o.channel, startedAt, beat: now() }), { mode: 0o600 });
  await beat();
  heart = setInterval(() => { void beat().catch(() => {}); }, 5_000);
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
    const worker = spawn(process.execPath, [import.meta.filename, "serve", home, device], { detached: true, stdio: "ignore", windowsHide: true });
    worker.unref();
    process.stdout.write(String(worker.pid ?? ""));
    return;
  }
  if (mode !== "serve") process.exit(2);
  const token = await readToken(home);
  if (!token) process.exit(2);
  const idle = Number(process.env.KHEREP_LOCAL_WORKER_IDLE_MS);
  await startWorker({ home, channel: channelOf(home), token, device, idleMs: Number.isInteger(idle) && idle > 0 ? idle : IDLE_MS });
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => process.exit(1));
}
