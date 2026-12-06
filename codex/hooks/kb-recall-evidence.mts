import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { codexConfigPath } from "./research-common.mts";

// The broker's semantic-trace grammar (issues #1020, #1028). The summary is
// written by the machine-format CLI; a ranking line by the backend that ranked.
// Each backend's ranking line is strict, so a line of one backend never passes
// as the other's.
export const RECALL_SUMMARY = /^semantic-trace\tbackend=(model:codex|local|twg)\tstatus=(hit|no match|unavailable)$/;
const TERRA_RANKING = /^semantic-trace\tbackend=model:codex\tmodel=gpt-6\.1-terra\tcandidates=\d{1,6}\tpool_ms=\d{1,10}\tmodel_ms=\d{1,10}\tinput_tokens=(?:\d{1,10}|unknown)\toutput_tokens=(?:\d{1,10}|unknown)$/;
export const LOCAL_RANKING = /^semantic-trace\tbackend=local\tmodel=[a-z0-9.-]{1,48}\tmodel_sha256=[0-9a-f]{12}\tengine=ort-\d{1,3}\.\d{1,3}\.\d{1,3}\tdevice=(?:dml|coreml|cpu)\tfallback=(?:none|no-ep|ep-init|oom|probe|forced|bench-slow|bench-unavailable|memory)\tworker=(?:started|reused|none)\tcandidates=\d{1,6}\tpool_ms=\d{1,10}\tload_ms=\d{1,10}\tmodel_ms=\d{1,10}$/;
export function rankingBackend(line: string): "model:codex" | "local" | null {
  return TERRA_RANKING.test(line) ? "model:codex" : LOCAL_RANKING.test(line) ? "local" : null;
}

const NATIVE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
interface Identity { session_id?: unknown; turn_id?: unknown }
type Status = "hit" | "empty" | "privacy";
export const recallDigest = (context: string): string => createHash("sha256").update(context).digest("hex");

function location(input: Identity, env: NodeJS.ProcessEnv): string | undefined {
  const { session_id: session, turn_id: turn } = input;
  if (typeof session !== "string" || !NATIVE_ID.test(session) || typeof turn !== "string" || !NATIVE_ID.test(turn)) return;
  const codexHome = path.dirname(path.dirname(codexConfigPath(env)));
  if (!path.isAbsolute(codexHome)) return;
  return path.join(codexHome, ".cache", "kherep-recall", session.toLowerCase() + ".json");
}

// This receipt proves only that the hook emitted the full block. A matching
// developer response item in the same native turn is required at Stop.
export function saveRecallEvidence(input: Identity, status: Status, context: string, env: NodeJS.ProcessEnv): boolean {
  const file = location(input, env);
  if (!file) return false;
  const temporary = file + "." + randomUUID();
  try {
    const dir = path.dirname(file);
    const cache = path.dirname(dir);
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(cache).isDirectory()) return false;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) return false;
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, session: input.session_id, turn: input.turn_id,
      status, digest: recallDigest(context) }), { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
    return true;
  } catch {
    try { fs.unlinkSync(temporary); } catch { /* No usable receipt was written. */ }
    return false;
  }
}

export function deliveredRecall(input: Identity, digests: string[], env: NodeJS.ProcessEnv): Status | null {
  if (!digests.length) return null;
  const file = location(input, env);
  if (!file) return null;
  try {
    const dir = path.dirname(file);
    if (!fs.lstatSync(path.dirname(dir)).isDirectory() || !fs.lstatSync(dir).isDirectory()) return null;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 512) return null;
    const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
    if (receipt?.version === 1 && receipt.session === input.session_id && receipt.turn === input.turn_id
      && (receipt.status === "hit" || receipt.status === "empty" || receipt.status === "privacy")
      && typeof receipt.digest === "string" && /^[a-f0-9]{64}$/.test(receipt.digest) && digests.includes(receipt.digest)) {
      return receipt.status;
    }
    return null;
  } catch { return null; }
}
