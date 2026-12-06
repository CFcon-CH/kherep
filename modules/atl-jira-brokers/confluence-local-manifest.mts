// The pin of the `local` semantic backend (issue #1028): one model, one
// runtime, one device policy per Kherep version. Hosts never choose their own
// model, because two hosts with different models would rank differently.
//
// The files are fetched only by the source-only consent command
// (local-ranker/cli.mts approve) into a cache outside every repository. This
// module holds data and pure functions only: no network, no filesystem.
import { createHash } from "node:crypto";

export interface PinnedFile {
  // The name in the cache; model.onnx_data must sit beside model.onnx under
  // exactly this name, because the graph references it as external data.
  name: string;
  repo: string;
  revision: string;
  path: string;
  size: number;
  sha256: string;
}

export interface LocalManifest {
  model: string;
  source: string;
  license: string;
  files: PinnedFile[];
  runtime: { onnxruntime: string; tokenizers: string; lockSha256: string };
}

// Lead decision 1 on #1028: the community FP32 conversion at a fixed revision,
// BAAI's own tokenizer. Sizes and sha256 read from the Hugging Face API on
// 2026-11-30 (LFS entries; tokenizer_config.json hashed from the raw file).
const ONNX = { repo: "onnx-community/bge-reranker-v2-m3-ONNX", revision: "6f5ff65298512715a1e669753bc754d2bc8f367b" };
const BAAI = { repo: "BAAI/bge-reranker-v2-m3", revision: "953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e" };

export const LOCAL_PIN: LocalManifest = {
  model: "bge-reranker-v2-m3",
  source: BAAI.repo,
  license: "apache-2.0",
  files: [
    { name: "model.onnx", ...ONNX, path: "onnx/model.onnx", size: 656_891,
      sha256: "faae32b124a9d54afb7e89b5e9896e03c18a9552d56d1d6b273a709a83012486" },
    { name: "model.onnx_data", ...ONNX, path: "onnx/model.onnx_data", size: 2_271_088_656,
      sha256: "f009aa6c6cf21986fd7e0021fa66b20ccce27abc6900a57c7109c8496811bcbe" },
    { name: "tokenizer.json", ...BAAI, path: "tokenizer.json", size: 17_098_273,
      sha256: "69564b696052886ed0ac63fa393e928384e0f8caada38c1f4864a9bfbf379c15" },
    { name: "tokenizer_config.json", ...BAAI, path: "tokenizer_config.json", size: 1_173,
      sha256: "7e4c1cc848840aeccdd763458c18dd525eb0f795c992e00ebe9c28554e7db2d4" },
  ],
  // lockSha256 is the sha256 of local-ranker/runtime/package-lock.json; a test
  // keeps the two equal, so the installed broker can check the runtime
  // directory without reading the source-only lockfile.
  runtime: { onnxruntime: "1.31.1", tokenizers: "0.2.0",
    lockSha256: "c5b79af3f491a473a170118c130093e7748d3b93a6343f9c3c6ebd365002fb85" },
};

// Identifies a manifest in the host records (approval, verify, bench): a
// record written for another pin is never read as this one.
export function manifestId(manifest: LocalManifest = LOCAL_PIN): string {
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex").slice(0, 16);
}

export const short = (sha256: string): string => sha256.slice(0, 12);
export const weightsOf = (manifest: LocalManifest): PinnedFile =>
  manifest.files.find((file) => file.name === "model.onnx_data") ?? manifest.files[0]!;

// Lead decision 2: DirectML on Windows x64, CoreML on Apple Silicon, CPU
// everywhere; Linux GPU is out of v1. Never two devices within one ranking.
export type Device = "dml" | "coreml" | "cpu";
export type VerifyFailure = "no-ep" | "ep-init" | "oom" | "probe";
export type Fallback = VerifyFailure | "none" | "forced" | "bench-slow" | "bench-unavailable" | "memory";

// Platforms with a bundled onnxruntime-node 1.31.1 binary. darwin/x64 has
// none (design D4): it fails closed.
const RUNTIME_BUILDS = new Set(["win32/x64", "win32/arm64", "linux/x64", "linux/arm64", "darwin/arm64"]);
export const runtimeBuilt = (platform: string, arch: string): boolean => RUNTIME_BUILDS.has(`${platform}/${arch}`);

export function gpuDeviceFor(platform: string, arch: string): Device | null {
  if (platform === "win32" && arch === "x64") return "dml";
  if (platform === "darwin" && arch === "arm64") return "coreml";
  return null;
}

// Determinism (lead decision 3): fixed threads, batch 1, scores on a 0.01
// grid, ties by pool position then page id. XLM-R pair template ids.
export const INTRA_OP_THREADS = 4;
export const MAX_POSITIONS = 512;
export const SPECIAL = { cls: 0, sep: 2 } as const;
export const COREML_FLAGS = 0x010 | 0x020; // MLProgram, CPU and GPU without the fp16 ANE
export const PROBE_TOLERANCE = 0.005;

// Lead decision 4: the recall hooks keep their budgets; the broker deadline
// counts from process start. An explicit search may fall back to CPU.
export const RECALL_TIMEOUT_MS = 12_000;
export const SEARCH_TIMEOUT_MS = 90_000;
export const PIN_GATE_MS = 10_000;
