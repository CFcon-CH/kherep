import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { codexConfigPath } from "./research-common.mts";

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
