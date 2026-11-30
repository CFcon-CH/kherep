// The broker side of the resident local ranker (issue #1028): find the one
// worker of this host and user, or start it under the host-wide lock so that
// exactly one starter wins while the others wait and then reuse it. A worker
// that does not answer its ping is replaced under the same lock.
import { readFile } from "node:fs/promises";

import { call, channelOf, newToken, readToken, workerFile } from "./confluence-local-channel.mts";
import { acquireLock, type LockDeps } from "./confluence-local-lock.mts";
import type { Device } from "./confluence-local-manifest.mts";
import { launchWorker } from "./confluence-local-worker.mts";

export const PING_MS = 1_500;
// A worker writes a heartbeat into worker.json; only a recently alive pid is
// ever killed, so a pid the system has since reused is left alone.
export const KILL_WINDOW_MS = 2 * 60_000;

export interface WorkerDeps {
  launch?: (home: string, device: Device) => Promise<unknown>;
  kill?: (pid: number) => void;
  alive?: (pid: number) => boolean;
  pingMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Connection { channel: string; token: string; started: boolean; startMs: number }
export type Answer = { scores: number[]; device: Device; load_ms: number; model_ms: number } | { error: string; kind: string } | { late: string };

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function replaceStale(home: string, deps: WorkerDeps, now: number): Promise<void> {
  const record = await readFile(workerFile(home), "utf8").then((t) => JSON.parse(t) as { pid?: unknown; beat?: unknown; startedAt?: unknown }, () => null);
  const pid = typeof record?.pid === "number" ? record.pid : 0;
  const beat = typeof record?.beat === "number" ? record.beat : typeof record?.startedAt === "number" ? record.startedAt : 0;
  if (!pid || pid === process.pid || now - beat > KILL_WINDOW_MS || !(deps.alive ?? processAlive)(pid)) return;
  try {
    (deps.kill ?? ((p: number) => process.kill(p)))(pid);
  } catch { /* gone since the check */ }
}

export async function connectWorker(home: string, device: Device, deadlineAt: number, deps: WorkerDeps = {}, lockDeps: LockDeps = {},
  beforeStart: () => string | null = () => null): Promise<Connection | { error: string } | { late: string }> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const channel = channelOf(home);
  const pingMs = deps.pingMs ?? PING_MS;
  const ping = async (token?: string) => {
    const key = token ?? await readToken(home);
    if (!key) return "";
    const answer = await call(channel, { token: key, op: "ping" }, Math.min(pingMs, Math.max(1, deadlineAt - now())));
    return answer?.ok === true ? key : "";
  };
  const started = now();
  const warm = await ping();
  if (warm) return { channel, token: warm, started: false, startMs: 0 };
  const lock = await acquireLock(home, deadlineAt, lockDeps);
  if ("error" in lock) return lock;
  try {
    // Another starter may have won while this one waited for the lock.
    const reused = await ping();
    if (reused) return { channel, token: reused, started: false, startMs: 0 };
    const memory = beforeStart();
    if (memory) return { error: memory };
    await replaceStale(home, deps, now());
    const token = await newToken(home);
    try {
      await (deps.launch ?? launchWorker)(home, device);
    } catch {
      return { error: "the local ranker worker did not start" };
    }
    while (now() < deadlineAt) {
      if (await ping(token)) return { channel, token, started: true, startMs: now() - started };
      await sleep(50);
    }
    return { late: "while the worker started" };
  } finally {
    await lock.release();
  }
}

// Ends a running worker (verify, bench and the judge load or need the GPU
// themselves). True when a worker answered; false when none was running.
export async function stopWorker(home: string): Promise<boolean> {
  const token = await readToken(home);
  if (!token) return false;
  const answer = await call(channelOf(home), { token, op: "stop" }, PING_MS);
  if (answer?.ok !== true) return false;
  for (let i = 0; i < 100 && await call(channelOf(home), { token, op: "ping" }, 200); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  return true;
}

// One ranking on the worker. Silence until the deadline is an unresponsive
// worker; the next caller's ping finds it and replaces it.
export async function rankOnWorker(connection: Connection, query: string, passages: string[], device: Device, deadlineAt: number,
  now: () => number = Date.now): Promise<Answer> {
  const answer = await call(connection.channel, { token: connection.token, op: "rank", query, passages, device, deadlineAt },
    Math.max(1, deadlineAt - now()) + 2_000);
  if (!answer) return { error: "the local ranker worker did not answer", kind: "worker" };
  if (typeof answer.late === "string") return { late: answer.late };
  if (typeof answer.error === "string") return { error: answer.error, kind: String(answer.kind ?? "score") };
  const scores = answer.scores;
  if (!Array.isArray(scores) || scores.length !== passages.length || !scores.every((s) => typeof s === "number" && Number.isFinite(s))) {
    return { error: "the local ranker returned an invalid score", kind: "score" };
  }
  return { scores, device: answer.device as Device, load_ms: Number(answer.load_ms) || 0, model_ms: Number(answer.model_ms) || 0 };
}
