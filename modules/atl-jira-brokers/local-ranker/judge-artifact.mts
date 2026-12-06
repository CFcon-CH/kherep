import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

export const MAX_JUDGE_BYTES = 64 * 1024;

export function decodeJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export function missingPath(file: string): boolean {
  try { lstatSync(file); return false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

export function freshOutput(output: string): string {
  const canonical = path.join(realpathSync(path.dirname(output)), path.basename(output));
  if (!missingPath(canonical)) throw new Error("judgment output already exists");
  return canonical;
}

function readBoundedArtifact(file: string): Buffer {
  const before = lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > MAX_JUDGE_BYTES || path.relative(file, realpathSync(file))) {
    throw new Error("judgment artifact is unsafe");
  }
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.nlink !== 1 || current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size) {
      throw new Error("judgment artifact changed before read");
    }
    const bytes = Buffer.alloc(current.size + 1);
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    if (read !== current.size) throw new Error("judgment artifact changed during read");
    return bytes.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

export function readJudgment(bytes: Buffer, expected: string): { verdict: boolean | null; model: string } {
  const receipt = decodeJson(bytes) as { schema_valid?: unknown; private?: unknown; transport?: unknown;
    artifact?: unknown; artifact_sha256?: unknown; model?: unknown } | null;
  const model = typeof receipt?.model === "string" ? receipt.model : "";
  if (receipt?.schema_valid !== true || receipt.private !== true || receipt.transport !== "local"
    || typeof receipt.artifact !== "string" || !path.isAbsolute(receipt.artifact) || path.relative(expected, receipt.artifact)) {
    return { verdict: null, model };
  }
  const body = readBoundedArtifact(expected);
  if (createHash("sha256").update(body).digest("hex") !== receipt.artifact_sha256) return { verdict: null, model };
  const { response } = decodeJson(body) as { response?: unknown };
  if (typeof response !== "string") return { verdict: null, model };
  const result = JSON.parse(response) as { on_topic?: unknown } | null;
  return { verdict: typeof result?.on_topic === "boolean" ? result.on_topic : null, model };
}
