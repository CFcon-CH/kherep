// The host side of the `local` backend (issue #1028): where the approved files
// live, the three host records, and the readiness check before any request.
// No network code: the files arrive only through the source-only consent
// command, so an installed broker can read the cache but never fill it.
//
//   <home>/approval.json       written last by `approve`: manifest id and file pins
//   <home>/devices.json        written by `verify`: which device passed the probe
//   <home>/bench.json          written by `bench`: load and run time, peak RSS per device
//   <home>/models/<sha12>/     model.onnx, model.onnx_data, tokenizer.json, tokenizer_config.json
//   <home>/runtime/<sha12>/    package.json, package-lock.json, node_modules/
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { LOCAL_PIN, manifestId, runtimeBuilt, short, weightsOf, type Device, type Fallback, type LocalManifest }
  from "./confluence-local-manifest.mts";

export const APPROVE_HINT = "run node modules/atl-jira-brokers/local-ranker/cli.mts approve in the Kherep source checkout";

export function cacheHome(env: NodeJS.ProcessEnv, platform: string = process.platform, home: string = os.homedir()): string {
  const override = env.KHEREP_LOCAL_RANKER_HOME?.trim();
  if (override) return path.resolve(override);
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  if (platform === "win32") return join(env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local"), "kherep", "local-ranker");
  if (platform === "darwin") return join(home, "Library", "Caches", "kherep", "local-ranker");
  return join(env.XDG_CACHE_HOME?.trim() || join(home, ".cache"), "kherep", "local-ranker");
}

export const modelDir = (home: string, manifest: LocalManifest = LOCAL_PIN) => path.join(home, "models", short(weightsOf(manifest).sha256));
export const runtimeDir = (home: string, manifest: LocalManifest = LOCAL_PIN) => path.join(home, "runtime", short(manifest.runtime.lockSha256));

export interface DeviceVerdict { ok: boolean; reason?: Exclude<Fallback, "none" | "forced">; maxDelta?: number }
export interface DevicesRecord { schema: 1; manifest: string; reference: "ok" | "missing"; tokens: "ok" | "fail" | "missing"; devices: Partial<Record<Device, DeviceVerdict>> }
export interface BenchEntry { hash_ms: number; load_ms: number; model_ms: number; worst_ms: number; rss_mb: number }
export interface BenchRecord { schema: 1; manifest: string; devices: Partial<Record<Device, BenchEntry>> }
export interface ApprovalRecord { schema: 1; manifest: string; approvedAt: string; files: { name: string; size: number; sha256: string }[] }

export interface Ready { home: string; models: string; runtime: string; devices: DevicesRecord; bench: BenchRecord }

async function record<T extends { schema?: unknown; manifest?: unknown }>(file: string, id: string): Promise<T | "absent" | "other"> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return "absent";
  }
  try {
    const value = JSON.parse(text) as T;
    return value && value.schema === 1 && value.manifest === id ? value : "other";
  } catch {
    return "other";
  }
}

async function packageVersion(dir: string, name: string): Promise<string | undefined> {
  try {
    return (JSON.parse(await readFile(path.join(dir, "node_modules", ...name.split("/"), "package.json"), "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

// The cheap check that runs before any request: records for this pin, the
// runtime at the pinned versions, every file present at its pinned size. A
// host without approval makes no CQL request. The full hash runs at load
// (hashFiles), in parallel with the pool.
export async function readiness(options: { env: NodeJS.ProcessEnv; platform: string; arch: string; home?: string; manifest?: LocalManifest }): Promise<Ready | { error: string }> {
  const manifest = options.manifest ?? LOCAL_PIN;
  if (!runtimeBuilt(options.platform, options.arch)) return { error: `the local ranker runtime has no build for ${options.platform}/${options.arch}` };
  const home = options.home ?? cacheHome(options.env, options.platform);
  const id = manifestId(manifest);
  const approval = await record<ApprovalRecord>(path.join(home, "approval.json"), id);
  if (approval === "absent") return { error: `the local ranker is not approved on this host; ${APPROVE_HINT}` };
  if (approval === "other") return { error: "the approved local ranker is not the pinned one; run approve again" };
  const devices = await record<DevicesRecord>(path.join(home, "devices.json"), id);
  if (typeof devices === "string") return { error: "the local ranker is not verified on this host; run local-ranker/cli.mts verify" };
  if (devices.reference !== "ok" || devices.tokens === "missing") {
    return { error: "the local ranker has no committed reference scores yet, so no device is verified" };
  }
  if (devices.tokens !== "ok") return { error: "the local tokenizer failed its token-id parity probe" };
  const bench = await record<BenchRecord>(path.join(home, "bench.json"), id);
  if (typeof bench === "string") return { error: "the local ranker has no bench record on this host; run local-ranker/cli.mts bench" };
  const runtime = runtimeDir(home, manifest);
  if (await packageVersion(runtime, "onnxruntime-node") !== manifest.runtime.onnxruntime
    || await packageVersion(runtime, "@huggingface/tokenizers") !== manifest.runtime.tokenizers) {
    return { error: "the local ranker runtime is missing or not the pinned version; run approve again" };
  }
  const models = modelDir(home, manifest);
  for (const file of manifest.files) {
    const size = await stat(path.join(models, file.name)).then((s) => (s.isFile() ? s.size : -1), () => -1);
    if (size !== file.size) return { error: `the local ranker file ${file.name} is missing or does not match its pin` };
  }
  return { home, models, runtime, devices, bench };
}

export function sha256File(file: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file, { signal }).on("error", reject).on("data", (chunk) => hash.update(chunk)).on("end", () => resolve(hash.digest("hex")));
  });
}

// Lead decision 9: the full sha256 at approve and at every load.
// A cached local ranking also verifies the model files before reuse.
export async function hashFiles(models: string, manifest: LocalManifest = LOCAL_PIN, signal?: AbortSignal): Promise<{ error: string } | null> {
  for (const file of manifest.files) {
    const digest = await sha256File(path.join(models, file.name), signal).catch(() => "");
    if (digest !== file.sha256) return { error: `the local ranker file ${file.name} is missing or does not match its pin` };
  }
  return null;
}
