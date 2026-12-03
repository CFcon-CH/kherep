// Shared fakes for the `local` backend tests (issue #1028): a cache home with
// small fake model files, a manifest that pins exactly those bytes, the three
// host records, a fake runtime directory, a fake scorer and a scripted worker
// on a real local channel. Synthetic text only; no model, no network.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import type { BenchRecord, DevicesRecord } from "./confluence-local-cache.mts";
import { Lines, newChannel, newSecret, parse, prepareRunDir, proof, writeRecord, type WorkerRecord } from "./confluence-local-channel.mts";
import { LOCAL_PIN, manifestId, short, type Device, type LocalManifest } from "./confluence-local-manifest.mts";
import type { CreateScorer } from "./confluence-local-scorer.mts";
import { startWorker, type Worker } from "./confluence-local-worker.mts";

const FAKE_BYTES: Record<string, string> = {
  "model.onnx": "fake graph",
  "model.onnx_data": "fake weights",
  "tokenizer.json": "{\"fake\":\"tokenizer\"}",
  "tokenizer_config.json": "{\"fake\":\"config\"}",
};

export const sha = (text: string) => createHash("sha256").update(text).digest("hex");

export function fakeManifest(): LocalManifest {
  return {
    ...LOCAL_PIN,
    files: LOCAL_PIN.files.map((file) => ({ ...file, size: Buffer.byteLength(FAKE_BYTES[file.name]!), sha256: sha(FAKE_BYTES[file.name]!) })),
    runtime: { ...LOCAL_PIN.runtime, lockSha256: sha("fake lock") },
  };
}

export interface CacheOptions {
  approval?: boolean | "other";
  devices?: Partial<DevicesRecord> | false;
  bench?: Partial<Record<Device, number>> | false; // rss in MB per device
  runtimeVersion?: string;
  skipFile?: string;
}

export function fakeCache(options: CacheOptions = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "kherep-local-"));
  const manifest = fakeManifest();
  const id = manifestId(manifest);
  const write = (rel: string, value: unknown) => {
    mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    writeFileSync(path.join(home, rel), typeof value === "string" ? value : JSON.stringify(value));
  };
  const models = path.join("models", short(manifest.files[1]!.sha256));
  for (const [name, bytes] of Object.entries(FAKE_BYTES)) if (name !== options.skipFile) write(path.join(models, name), bytes);
  const runtime = path.join("runtime", short(manifest.runtime.lockSha256), "node_modules");
  write(path.join(runtime, "onnxruntime-node", "package.json"), { version: options.runtimeVersion ?? manifest.runtime.onnxruntime });
  write(path.join(runtime, "@huggingface", "tokenizers", "package.json"), { version: manifest.runtime.tokenizers });
  if (options.approval !== false) write("approval.json", { schema: 1, manifest: options.approval === "other" ? "0000" : id, approvedAt: "2026-11-30T00:00:00Z", files: [] });
  if (options.devices !== false) {
    write("devices.json", { schema: 1, manifest: id, reference: "ok", tokens: "ok",
      devices: { dml: { ok: true }, coreml: { ok: true }, cpu: { ok: true } }, ...options.devices });
  }
  if (options.bench !== false) {
    const rss = options.bench ?? { dml: 3000, coreml: 3000, cpu: 4000 };
    const devices = Object.fromEntries(Object.entries(rss).map(([device, mb]) =>
      [device, { hash_ms: 1, load_ms: 1, model_ms: 1, worst_ms: 3, rss_mb: mb }]));
    write("bench.json", { schema: 1, manifest: id, devices } satisfies BenchRecord);
  }
  return { home, manifest, id, models: path.join(home, models), write, remove: () => rmSync(home, { recursive: true, force: true }) };
}

// Scores from a table keyed by passage text; a fixed default otherwise. Records
// every load with its device, so a test can see that devices are never mixed.
export function fakeScorer(table: Record<string, number> = {}, options: { failLoad?: Partial<Record<Device, Error>> } = {}) {
  const loads: Device[] = [];
  const scored: { device: Device; passage: string }[] = [];
  let released = 0;
  const create: CreateScorer = async ({ device }) => {
    loads.push(device);
    const failure = options.failLoad?.[device];
    if (failure) throw failure;
    return {
      async score(_query, passage) {
        scored.push({ device, passage });
        return table[passage] ?? 0;
      },
      async release() { released++; },
    };
  };
  return { create, loads, scored, released: () => released };
}

// Workers started in this test process through the broker's launch seam: the
// real worker server and channel, with the fake scorer and the fake manifest.
export function inProcessWorkers(manifest: LocalManifest, create: CreateScorer, options: { idleMs?: number } = {}) {
  const workers: Worker[] = [];
  const launches: Device[] = [];
  let exits = 0;
  const launch = async (home: string, device: Device) => {
    launches.push(device);
    workers.push(await startWorker({ home, device, create, manifest,
      idleMs: options.idleMs ?? 60_000, onExit: () => { exits++; } }));
  };
  return { launch, workers, launches, exits: () => exits, closeAll: () => Promise.all(workers.map((worker) => worker.close())) };
}

// A scripted worker on a real channel: it completes the handshake with its own
// secret (or, when untrusted, with a different one) and answers each request
// through the handler; a null answer closes the connection without a reply.
export type WorkerAnswer = Record<string, unknown> | null;
export async function scriptedWorker(home: string, handler: (request: Record<string, unknown>) => WorkerAnswer | Promise<WorkerAnswer>,
  options: { untrusted?: boolean } = {}) {
  await prepareRunDir(home);
  const record: WorkerRecord = { pid: process.pid, channel: newChannel(home), secret: newSecret(), startedAt: Date.now(), beat: Date.now() };
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    const lines = new Lines(socket);
    void (async () => {
      const hello = parse(await lines.next());
      const nonce = randomBytes(32).toString("hex");
      const key = options.untrusted ? newSecret() : record.secret;
      socket.write(JSON.stringify({ nonce, proof: proof(key, "worker", String(hello?.hello), nonce) }) + "\n");
      const message = parse(await lines.next());
      const answer = message ? await handler(message.request as Record<string, unknown>) : null;
      if (answer === null) socket.destroy();
      else socket.end(JSON.stringify(answer) + "\n");
    })();
  });
  await new Promise<void>((resolve) => server.listen(record.channel, resolve));
  return { record, write: () => writeRecord(home, record), close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
