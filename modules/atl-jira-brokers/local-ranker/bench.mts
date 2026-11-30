// Source checkout only (issue #1028): `bench`. Synthetic text only, no page
// content. Each run is a fresh Node process, exactly like one broker search:
// full hash, runtime and model load, then 65 candidates (40 title-only, 25 with
// a 240-character excerpt, the shape of POOL_CAP). The parent records the
// worst of the runs per device; the broker reads the peak RSS for its memory
// check and the lead reads the pin gate (GPU worst-of-5 <= 10 s, decision 4).
import { spawn } from "node:child_process";
import path from "node:path";

import { hashFiles, type BenchEntry, type BenchRecord } from "../confluence-local-cache.mts";
import { passageOf } from "../confluence-local-encode.mts";
import type { Device } from "../confluence-local-manifest.mts";
import { createScorerWith, loadRuntime } from "../confluence-local-scorer.mts";

const WORDS = ["synthetic", "queue", "owner", "delivery", "proxy", "certificate", "export", "nightly", "printer", "credential",
  "Freigabe", "Bestellung", "Zertifikat", "Schlüssel", "Dienst", "Ablauf", "Prüfung", "upgrade", "notes", "layout"];

export function syntheticPool(titles = 40, bodies = 25): { title: string; excerpt: string }[] {
  const word = (i: number) => WORDS[(i * 7 + 3) % WORDS.length]!;
  const phrase = (seed: number, n: number) => Array.from({ length: n }, (_, k) => word(seed + k)).join(" ");
  return [
    ...Array.from({ length: titles }, (_, i) => ({ title: phrase(i, 6), excerpt: "" })),
    ...Array.from({ length: bodies }, (_, i) => ({ title: phrase(i + 50, 6), excerpt: phrase(i + 90, 40).slice(0, 240) })),
  ];
}

export interface RunResult { hash_ms: number; load_ms: number; model_ms: number; total_ms: number; rss_mb: number }

// The child: one cold search on one device, timed from process start.
export async function benchChild(runtime: string, models: string, device: Device): Promise<RunResult> {
  const at = () => performance.now();
  const t0 = at();
  const hashed = await hashFiles(models);
  if (hashed) throw new Error("pin");
  const t1 = at();
  const scorer = await createScorerWith(loadRuntime(runtime), models, device);
  const t2 = at();
  for (const entry of syntheticPool()) await scorer.score("synthetic queue owner delivery Prüfung", passageOf(entry));
  const t3 = at();
  await scorer.release();
  return { hash_ms: Math.round(t1 - t0), load_ms: Math.round(t2 - t1), model_ms: Math.round(t3 - t2), total_ms: Math.round(at()),
    rss_mb: Math.ceil(process.resourceUsage().maxRSS / 1024) };
}

export type SpawnRun = (device: Device) => Promise<RunResult | { error: string }>;

export const spawnRun = (runtime: string, models: string): SpawnRun => (device) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "cli.mts"), "bench-child", runtime, models, device],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
  child.on("error", () => resolve({ error: "spawn" }));
  child.on("close", (code) => {
    try {
      resolve(code === 0 ? JSON.parse(out) as RunResult : { error: `exit-${code}` });
    } catch {
      resolve({ error: "unreadable" });
    }
  });
});

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

export async function benchHost(devices: readonly Device[], runs: number, run: SpawnRun, manifest: string,
  log: (line: string) => void): Promise<BenchRecord> {
  const record: BenchRecord = { schema: 1, manifest, devices: {} };
  for (const device of devices) {
    const results: RunResult[] = [];
    for (let i = 0; i < runs; i++) {
      const result = await run(device);
      if ("error" in result) {
        log(`bench\t${device}\trun=${i + 1}\terror=${result.error}`);
        break;
      }
      results.push(result);
      log(`bench\t${device}\trun=${i + 1}\thash_ms=${result.hash_ms}\tload_ms=${result.load_ms}\tmodel_ms=${result.model_ms}\ttotal_ms=${result.total_ms}\trss_mb=${result.rss_mb}`);
    }
    if (results.length !== runs) continue;
    const entry: BenchEntry = { hash_ms: median(results.map((r) => r.hash_ms)), load_ms: median(results.map((r) => r.load_ms)),
      model_ms: median(results.map((r) => r.model_ms)), worst_ms: Math.max(...results.map((r) => r.total_ms)),
      rss_mb: Math.max(...results.map((r) => r.rss_mb)) };
    record.devices[device] = entry;
  }
  return record;
}
