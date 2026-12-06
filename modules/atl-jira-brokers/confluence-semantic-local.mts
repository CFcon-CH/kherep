// The `local` backend of the semantic seam (issue #1028): the same live pool as
// the model backend, ranked on this host by the pinned cross-encoder. Nothing
// leaves the host except the one CQL request the pool already makes.
//
// The model lives in ONE resident worker per host and user, shared by the
// Claude and Codex brokers (confluence-local-worker.mts); this module checks
// readiness, chooses the device, connects to or starts the worker, and orders
// its scores. Every failure is an error with one reason, never a fallback to
// `model` or `twg` and never a partial ranking. A GPU that fails during an
// explicit search hands the WHOLE query to CPU; in recall it fails closed,
// because CPU does not fit the recall budget (lead decision 4).
import { realpath } from "node:fs/promises";
import os from "node:os";

import { connectWorker, rankOnWorker, type WorkerDeps } from "./confluence-local-client.mts";
import { hashFiles, readiness, type BenchEntry, type DevicesRecord } from "./confluence-local-cache.mts";
import { passageOf, rankOrder } from "./confluence-local-encode.mts";
import type { LockDeps } from "./confluence-local-lock.mts";
import { gpuDeviceFor, LOCAL_PIN, RECALL_TIMEOUT_MS, SEARCH_TIMEOUT_MS, short, weightsOf, type Device, type Fallback,
  type LocalManifest } from "./confluence-local-manifest.mts";
import { buildPool, freshRankingHint, rankBinding, recallBinding, reuseRanking, type RecallRankingCache } from "./confluence-semantic-pool.mts";
import type { Proposals, SemanticPool } from "./confluence-semantic.mts";

// The seams a test replaces: no model process, no clock, no host memory.
export interface LocalRanker {
  manifest?: LocalManifest;
  home?: string;
  arch?: string;
  freemem?: () => number;
  start?: number;
  lock?: LockDeps;
  worker?: WorkerDeps;
}

export interface LocalDeps {
  env?: NodeJS.ProcessEnv;
  pool?: SemanticPool;
  recallCache?: RecallRankingCache;
  platform?: string;
  now?: () => number;
  trace?: (line: string) => void;
  localRanker?: LocalRanker;
}

// The strict trace grammar; the Codex recall hook holds the same pattern.
// worker=none only for an empty pool, where no worker is contacted.
export const LOCAL_TRACE = /^semantic-trace\tbackend=local\tmodel=[a-z0-9.-]{1,48}\tmodel_sha256=[0-9a-f]{12}\tengine=ort-\d{1,3}\.\d{1,3}\.\d{1,3}\tdevice=(?:dml|coreml|cpu)\tfallback=(?:none|no-ep|ep-init|oom|probe|forced)\tworker=(?:started|reused|none)\tcandidates=\d{1,6}\tpool_ms=\d{1,10}\tload_ms=\d{1,10}\tmodel_ms=\d{1,10}$/;

export const GPU_REQUIRED = "local backend needs a GPU within the recall budget";

type Choice = { device: Device; fallback: Fallback } | { error: string };

export function chooseDevice(gpu: Device | null, record: DevicesRecord, forced = ""): Choice {
  const cpu = record.devices.cpu?.ok ? { device: "cpu" as const } : null;
  const wanted = forced.trim().toLowerCase();
  if (wanted === "cpu") return cpu ? { ...cpu, fallback: "forced" } : { error: "the CPU device of the local ranker did not pass verify on this host" };
  if (wanted && wanted !== "auto") return { error: `KHEREP_LOCAL_DEVICE "${forced.trim()}" is not one of auto, cpu` };
  const verdict = gpu ? record.devices[gpu] : undefined;
  if (gpu && verdict?.ok) return { device: gpu, fallback: "none" };
  const fallback = verdict?.reason ?? "no-ep";
  return cpu ? { ...cpu, fallback } : { error: "no device of the local ranker passed verify on this host" };
}

function memoryError(bench: BenchEntry | undefined, device: Device, free: number): string | null {
  if (!bench) return `the local ranker has no bench record for ${device} on this host; run local-ranker/cli.mts bench`;
  const need = bench.rss_mb * 1024 * 1024;
  if (free >= need) return null;
  const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
  return `not enough free memory for the local ranker (need ${gb(need)} GB, free ${gb(free)} GB)`;
}

export async function localProposals(query: string, limit = 25, deps: LocalDeps = {}): Promise<Proposals> {
  const fail = (reason: string): Proposals => ({ titles: [], items: [], error: `semantic search did not run: ${reason}` });
  const { pool } = deps;
  if (!pool) return fail("the local backend needs the loaded space inventory, and the caller passed none");
  const env = deps.env ?? process.env;
  const io = deps.localRanker ?? {};
  const manifest = io.manifest ?? LOCAL_PIN;
  const freemem = io.freemem ?? os.freemem;
  const now = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;
  const arch = io.arch ?? process.arch;
  const recall = env.KHEREP_SEMANTIC_CONTEXT?.trim() === "recall";
  const configured = Number(env.KHEREP_LOCAL_TIMEOUT_MS);
  let timeoutMs = recall ? RECALL_TIMEOUT_MS : SEARCH_TIMEOUT_MS;
  if (Number.isInteger(configured) && configured > 0) timeoutMs = configured;
  // Elapsed time of the whole broker process, not of this function.
  const deadlineAt = (io.start ?? performance.timeOrigin) + timeoutMs;
  const exceeded = (what: string) => fail(`the local ranker exceeded ${Math.round(timeoutMs / 1000)} s ${what}`);

  const readinessOptions = { env, platform, arch, home: io.home, manifest };
  const ready = await readiness(readinessOptions);
  if ("error" in ready) return fail(ready.error);
  const choice = chooseDevice(gpuDeviceFor(platform, arch), ready.devices, env.KHEREP_LOCAL_DEVICE);
  if ("error" in choice) return fail(choice.error);
  if (recall && choice.device === "cpu") return fail(GPU_REQUIRED);
  // Checked before the CQL request and again, against a fresh reading, before a worker starts.
  const memoryFor = (device: Device) => memoryError(ready.bench.devices[device], device, freemem());
  const memory = memoryFor(choice.device);
  if (memory) return fail(memory);

  const started = now();
  const built = await buildPool(query, pool);
  if ("error" in built) return fail(built.error);
  const pooled = now();
  const trace = (device: Device, fallback: Fallback, worker: string, loadMs: number, modelMs: number) => (deps.trace ?? ((line: string) => console.error(line)))(
    ["semantic-trace", "backend=local", `model=${manifest.model}`, `model_sha256=${short(weightsOf(manifest).sha256)}`,
      `engine=ort-${manifest.runtime.onnxruntime}`, `device=${device}`, `fallback=${fallback}`, `worker=${worker}`,
      `candidates=${built.entries.length}`, `pool_ms=${pooled - started}`, `load_ms=${loadMs}`, `model_ms=${modelMs}`].join("\t"));
  if (!built.entries.length) {
    trace(choice.device, choice.fallback, "none", 0, 0);
    return { titles: [], items: [] };
  }
  if (now() >= deadlineAt) return exceeded("before the model loaded");


  const cache = recall ? deps.recallCache : undefined;
  const modelBinding = async (models: string, device: Device) => {
    const directory = await realpath(models).catch(() => undefined);
    return directory && recallBinding([directory, manifest, device]);
  };
  const provider = cache && await modelBinding(ready.models, choice.device);
  const binding = cache && provider && rankBinding(cache, "local", provider, query, limit, built.entries);
  const hint = cache?.hint;
  if (cache && binding && hint?.binding === binding) {
    if (now() >= deadlineAt) return exceeded("before revalidating cached labels");
    const currentMemory = memoryFor(choice.device);
    if (currentMemory) return fail(currentMemory);
    const reused = await reuseRanking(cache, binding, built.entries);
    if (now() >= deadlineAt) return exceeded("while revalidating cached labels");
    const current = await readiness(readinessOptions);
    if ("error" in current) return fail(current.error);
    const currentChoice = chooseDevice(gpuDeviceFor(platform, arch), current.devices, env.KHEREP_LOCAL_DEVICE);
    if ("error" in currentChoice) return fail(currentChoice.error);
    if (currentChoice.device === "cpu") return fail(GPU_REQUIRED);
    if (currentChoice.device !== choice.device || await modelBinding(current.models, currentChoice.device) !== provider) {
      return fail("the local ranker admission changed while revalidating cached labels");
    }
    const refreshedMemory = memoryError(current.bench.devices[currentChoice.device], currentChoice.device, freemem());
    if (refreshedMemory) return fail(refreshedMemory);
    if (now() >= deadlineAt) return exceeded("while revalidating cached labels");
    if (reused && freshRankingHint(hint, (cache.now ?? Date.now)())) {
      // The cache skips the worker's load-time hash, so verify the same pin here.
      const remaining = Math.ceil(deadlineAt - now());
      if (remaining <= 0) return exceeded("before verifying cached model files");
      const signal = AbortSignal.timeout(Math.min(remaining, 2_147_483_647));
      const integrity = await hashFiles(current.models, manifest, signal);
      if (signal.aborted || now() >= deadlineAt) return exceeded("while verifying cached model files");
      if (integrity) return fail(integrity.error);
      if (freshRankingHint(hint, (cache.now ?? Date.now)())) {
        cache.result = { binding, reused: true };
        return reused;
      }
    }
  }

  const connection = await connectWorker(ready.home, choice.device, deadlineAt, { now, ...io.worker }, io.lock, () => memoryFor(choice.device));
  if ("error" in connection) return fail(connection.error);
  if ("late" in connection) return exceeded(connection.late);
  const passages = built.entries.map(passageOf);
  let answer = await rankOnWorker(connection, query, passages, choice.device, deadlineAt, now);
  let fallback = choice.fallback;
  if ("kind" in answer && choice.device !== "cpu" && (answer.kind === "ep-init" || answer.kind === "oom")) {
    if (recall) return fail(GPU_REQUIRED);
    const cpuShort = ready.devices.devices.cpu?.ok ? memoryFor("cpu") : "no device of the local ranker passed verify on this host";
    if (cpuShort) return fail(cpuShort);
    fallback = answer.kind;
    answer = await rankOnWorker(connection, query, passages, "cpu", deadlineAt, now);
  }
  if ("error" in answer) return fail(answer.error);
  if ("late" in answer) return exceeded(answer.late);
  trace(answer.device, fallback, connection.started ? "started" : "reused", connection.startMs + answer.load_ms, answer.model_ms);
  const order = rankOrder(built.entries, answer.scores);
  if (cache && binding && order.length) cache.result = { binding, reused: false };
  const items = order.slice(0, limit).map((i) => ({ id: built.entries[i]!.id, title: built.entries[i]!.title, snippet: built.entries[i]!.excerpt }));
  return { titles: items.map((item) => item.title), items };
}
