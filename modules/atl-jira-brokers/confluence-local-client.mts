// The broker side of the resident local ranker (issue #1028): find the one
// worker of this host and user through its record, or start it under the
// host-wide lock so that exactly one starter wins while the others wait and
// then reuse it. A worker that does not answer its ping is replaced under the
// same lock. A peer that cannot prove the worker's secret is never sent a query
// and is never "replaced": the search fails closed with that reason.
import { call, readRecord, UNTRUSTED, type WorkerRecord } from "./confluence-local-channel.mts";
import { acquireLock, type LockDeps } from "./confluence-local-lock.mts";
import type { Device } from "./confluence-local-manifest.mts";
import { launchWorker } from "./confluence-local-worker.mts";

export const PING_MS = 1_500;
// The worker refreshes a heartbeat in worker.json; only a recently alive pid
// is ever killed, so a pid the system has since reused is left alone.
export const KILL_WINDOW_MS = 2 * 60_000;

export interface WorkerDeps {
  launch?: (home: string, device: Device) => Promise<unknown>;
  kill?: (pid: number) => void;
  alive?: (pid: number) => boolean;
  pingMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Connection { record: WorkerRecord; started: boolean; startMs: number }
export type Answer = { scores: number[]; device: Device; load_ms: number; model_ms: number } | { error: string; kind: string } | { late: string };

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function replaceStale(record: WorkerRecord | null, deps: WorkerDeps, now: number): void {
  if (!record || record.pid === process.pid || now - (record.beat || record.startedAt || 0) > KILL_WINDOW_MS || !(deps.alive ?? processAlive)(record.pid)) return;
  try {
    (deps.kill ?? ((pid: number) => process.kill(pid)))(record.pid);
  } catch { /* gone since the check */ }
}

export async function connectWorker(home: string, device: Device, deadlineAt: number, deps: WorkerDeps = {}, lockDeps: LockDeps = {},
  beforeStart: () => string | null = () => null): Promise<Connection | { error: string } | { late: string }> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pingMs = deps.pingMs ?? PING_MS;
  const ping = async (): Promise<WorkerRecord | null | "untrusted"> => {
    const record = await readRecord(home);
    if (!record) return null;
    const answer = await call(record, { op: "ping" }, Math.min(pingMs, Math.max(1, deadlineAt - now())));
    return answer === "untrusted" ? answer : answer?.ok === true ? record : null;
  };
  const started = now();
  const warm = await ping();
  if (warm === "untrusted") return { error: UNTRUSTED };
  if (warm) return { record: warm, started: false, startMs: 0 };
  const lock = await acquireLock(home, deadlineAt, lockDeps);
  if ("error" in lock) return lock;
  try {
    // Another starter may have won while this one waited for the lock.
    const reused = await ping();
    if (reused === "untrusted") return { error: UNTRUSTED };
    if (reused) return { record: reused, started: false, startMs: 0 };
    const memory = beforeStart();
    if (memory) return { error: memory };
    replaceStale(await readRecord(home), deps, now());
    try {
      await (deps.launch ?? launchWorker)(home, device);
    } catch {
      return { error: "the local ranker worker did not start" };
    }
    while (now() < deadlineAt) {
      const fresh = await ping();
      if (fresh === "untrusted") return { error: UNTRUSTED };
      if (fresh) return { record: fresh, started: true, startMs: now() - started };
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
  const record = await readRecord(home);
  if (!record) return false;
  const answer = await call(record, { op: "stop" }, PING_MS);
  if (answer === "untrusted" || answer?.ok !== true) return false;
  // The worker stops answering when its server closes, before the model is
  // released; its record goes only after the release, so wait for that.
  const released = async () => (await readRecord(home))?.channel !== record.channel;
  for (let i = 0; i < 100 && !(await released()); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  return true;
}

// One ranking on the worker. Silence until the deadline is an unresponsive
// worker; the next caller's ping finds it and replaces it.
export async function rankOnWorker(connection: Connection, query: string, passages: string[], device: Device, deadlineAt: number,
  now: () => number = Date.now): Promise<Answer> {
  const answer = await call(connection.record, { op: "rank", query, passages, device, deadlineAt }, Math.max(1, deadlineAt - now()) + 2_000);
  if (answer === "untrusted") return { error: UNTRUSTED, kind: "worker" };
  if (!answer) return { error: "the local ranker worker did not answer", kind: "worker" };
  if (typeof answer.late === "string") return { late: answer.late };
  if (typeof answer.error === "string") return { error: answer.error, kind: String(answer.kind ?? "score") };
  const scores = answer.scores;
  if (!Array.isArray(scores) || scores.length !== passages.length || !scores.every((s) => typeof s === "number" && Number.isFinite(s))) {
    return { error: "the local ranker returned an invalid score", kind: "score" };
  }
  return { scores, device: answer.device as Device, load_ms: Number(answer.load_ms) || 0, model_ms: Number(answer.model_ms) || 0 };
}
