// The only code that touches the third-party runtime (issue #1028, decision D1).
// onnxruntime-node and @huggingface/tokenizers are loaded with createRequire
// from the approved cache, never from this repository's dependencies, so the
// root `npm ci` installs nothing and `tsc` passes without them: the shapes used
// here are declared structurally below.
//
// One pair per run (batch 1), fixed threads and session options per device,
// so a score never depends on the other candidates (lead decision 3).
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import { pairIds } from "./confluence-local-encode.mts";
import { COREML_FLAGS, INTRA_OP_THREADS, SPECIAL, type Device } from "./confluence-local-manifest.mts";

interface OrtTensor { readonly data: ArrayLike<number | bigint> }
interface OrtSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release(): Promise<void>;
}
export interface OrtModule {
  InferenceSession: { create(file: string, options: Record<string, unknown>): Promise<OrtSession> };
  Tensor: new (type: "int64", data: BigInt64Array, dims: number[]) => OrtTensor;
  listSupportedBackends?: () => { name: string }[];
}
interface TokenizerLike {
  encode(text: string, options: { add_special_tokens: boolean }): { ids: number[] };
  token_to_id(token: string): number | undefined;
}
export interface TokenizersModule { Tokenizer: new (tokenizer: object, config: object) => TokenizerLike }
export interface Runtime { ort: OrtModule; tokenizers: TokenizersModule }

export type ScorerFailure = "ep-init" | "oom" | "load" | "inputs" | "score";

// The kind decides what the caller may do: a GPU that fails to start or runs
// out of memory may hand the whole query to CPU; a wrong model never may.
export class ScorerError extends Error {
  readonly kind: ScorerFailure;
  constructor(kind: ScorerFailure, message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface Scorer {
  score(query: string, passage: string): Promise<number>;
  release(): Promise<void>;
}

export type CreateScorer = (options: { runtime: string; models: string; device: Device }) => Promise<Scorer>;

export function loadRuntime(runtime: string): Runtime {
  const require = createRequire(path.join(runtime, "package.json"));
  try {
    return { ort: require("onnxruntime-node") as OrtModule, tokenizers: require("@huggingface/tokenizers") as TokenizersModule };
  } catch (error) {
    throw new ScorerError("load", `the local ranker could not load: ${firstLine(error)}`);
  }
}

export function sessionOptions(device: Device): Record<string, unknown> {
  const base = { executionMode: "sequential", graphOptimizationLevel: "all", intraOpNumThreads: INTRA_OP_THREADS, interOpNumThreads: 1, logSeverityLevel: 3 };
  // DirectML supports neither memory patterns nor parallel execution (ORT DirectML EP page).
  if (device === "dml") return { ...base, enableMemPattern: false, executionProviders: [{ name: "dml" }] };
  if (device === "coreml") return { ...base, executionProviders: [{ name: "coreml", coreMlFlags: COREML_FLAGS }] };
  return { ...base, executionProviders: ["cpu"] };
}

export const firstLine = (error: unknown) => String((error as Error)?.message ?? error).split(/\r?\n/)[0]!.slice(0, 160);
const OOM = /out of memory|bad_alloc|E_OUTOFMEMORY|0x8007000E|failed to allocate/i;

function failureOf(error: unknown, device: Device, stage: "load" | "score"): ScorerError {
  if (error instanceof ScorerError) return error;
  if (OOM.test(String((error as Error)?.message ?? error))) return new ScorerError("oom", `the local ranker ran out of memory on ${device}`);
  if (stage === "load" && device !== "cpu") return new ScorerError("ep-init", `the local ranker could not start ${device}: ${firstLine(error)}`);
  return new ScorerError(stage, stage === "load" ? `the local ranker could not load: ${firstLine(error)}` : "the local ranker returned an invalid score");
}

const int64 = (ort: OrtModule, values: readonly number[]) => new ort.Tensor("int64", BigInt64Array.from(values, BigInt), [1, values.length]);

export async function createScorerWith(rt: Runtime, models: string, device: Device): Promise<Scorer> {
  let tokenizer: TokenizerLike;
  let session: OrtSession;
  try {
    const [json, config] = await Promise.all(["tokenizer.json", "tokenizer_config.json"]
      .map(async (name) => JSON.parse(await readFile(path.join(models, name), "utf8")) as object));
    tokenizer = new rt.tokenizers.Tokenizer(json!, config!);
  } catch (error) {
    throw new ScorerError("load", `the local tokenizer could not load: ${firstLine(error)}`);
  }
  if (tokenizer.token_to_id("<s>") !== SPECIAL.cls || tokenizer.token_to_id("</s>") !== SPECIAL.sep) {
    throw new ScorerError("inputs", "the local tokenizer does not have the expected special tokens");
  }
  try {
    session = await rt.ort.InferenceSession.create(path.join(models, "model.onnx"), sessionOptions(device));
  } catch (error) {
    throw failureOf(error, device, "load");
  }
  if ([...session.inputNames].sort((a, b) => a.localeCompare(b, "en")).join(",") !== "attention_mask,input_ids" || !session.outputNames.includes("logits")) {
    await session.release().catch(() => {});
    throw new ScorerError("inputs", "the local model does not have the expected inputs");
  }
  const encoded = new Map<string, number[]>();
  const ids = (text: string) => {
    let value = encoded.get(text);
    if (!value) encoded.set(text, value = tokenizer.encode(text, { add_special_tokens: false }).ids);
    return value;
  };
  return {
    async score(query, passage) {
      const pair = pairIds(ids(query), ids(passage));
      let logit: number;
      try {
        const out = await session.run({ input_ids: int64(rt.ort, pair), attention_mask: int64(rt.ort, pair.map(() => 1)) });
        logit = Number(out.logits?.data[0]);
      } catch (error) {
        throw failureOf(error, device, "score");
      }
      if (!Number.isFinite(logit)) throw new ScorerError("score", "the local ranker returned an invalid score");
      return logit;
    },
    release: () => session.release().catch(() => {}),
  };
}

export const createScorer: CreateScorer = async ({ runtime, models, device }) => createScorerWith(loadRuntime(runtime), models, device);
