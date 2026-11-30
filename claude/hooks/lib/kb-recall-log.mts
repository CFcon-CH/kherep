// Issue #1031. Local records of the automatic knowledge-space recall, under
// <claude-home>/.cache/kb-recall/:
//
//   <session>.jsonl           one line per search or privacy skip: outcome, page
//                             ids, backend, the raw semantic-trace line (it
//                             carries no query), sha256 and length of the query.
//                             No prompt text, no query, no title. The read-back
//                             of a delivery compares its trace with the block.
//   <session>.dispatch.jsonl  one line per dispatch recall with its rendered
//                             block (page ids and titles, never the brief): the
//                             loop guard of lead decision 2 and the hand-over to
//                             the SubagentStart delivery (kb-recall-fallback.mts).
//   <session>.claims/         one empty marker per delivered dispatch record
//                             (sha256 of its tool_use_id), created exclusively.
//
// Nothing is written before a search or a skip happened. Every write failure is
// swallowed and never changes what the hook prints.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { MAX_SHOWN, outcomeLabel, type RecallResult } from "./kb-recall-format.mts";
import { sha256Hex } from "./kb-recall-gate.mts";

const SESSION = /^[A-Za-z0-9_-]{1,64}$/;
export const LOOP_GUARD_MS = 120_000;

export interface RecallRecord {
  ts: string;
  kind: "prompt" | "dispatch";
  prompt_id: string | null;
  tool_use_id: string | null;
  agent: string | null;
  outcome: "hits" | "empty" | "unavailable" | "skipped-privacy";
  hits: number;
  page_ids: string[];
  dropped: number;
  backend: string | null;
  trace: string | null;
  reason: string | null;
  query_sha256: string;
  query_chars: number;
  ms: number;
}

export interface DispatchRecord {
  ts: number;
  query_sha256: string;
  tool_use_id: string | null;
  agent: string | null;
  block: string;
  rewritten: boolean;
  // The dispatch hook's start (ms): the queue order of the SubagentStart delivery.
  started?: number;
  // Claim lines of the #1037 fallback; claims are marker files since #1039.
  claim?: string;
}

export function homeOf(invoked: string): string {
  return path.dirname(path.dirname(path.resolve(invoked)));
}

export function recallDir(home: string): string {
  return path.join(home, ".cache", "kb-recall");
}

export function sessionName(value: unknown): string {
  return typeof value === "string" && SESSION.test(value) ? value : "unknown";
}

export const idOrNull = (value: unknown): string | null =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;

function append(file: string, record: unknown): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {
    // A lost record never changes the hook's output.
  }
}

export function readLines<T>(file: string): T[] {
  let raw = "";
  try { raw = fs.readFileSync(file, "utf8"); } catch { return []; }
  const out: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    try { out.push(JSON.parse(line) as T); } catch { /* a half-written line */ }
  }
  return out;
}

// The log line of one search or skip: hash and length of the query, never its text.
export function recordOf(
  kind: RecallRecord["kind"],
  result: RecallResult,
  query: string,
  ms: number,
  ids: { prompt_id?: unknown; tool_use_id?: unknown; agent?: unknown } = {},
): RecallRecord {
  const shown = result.outcome === "hits" ? result.hits.slice(0, MAX_SHOWN) : [];
  return {
    ts: new Date().toISOString(),
    kind,
    prompt_id: idOrNull(ids.prompt_id),
    tool_use_id: idOrNull(ids.tool_use_id),
    agent: idOrNull(ids.agent),
    outcome: outcomeLabel(result),
    hits: shown.length,
    page_ids: shown.map((hit) => hit.id),
    dropped: result.outcome === "hits" ? result.dropped : 0,
    backend: result.outcome === "hits" || result.outcome === "empty" ? result.backend : null,
    trace: result.outcome === "skipped-privacy" ? null : result.trace,
    reason: result.outcome === "unavailable" ? result.reason : null,
    query_sha256: sha256Hex(query),
    query_chars: query.length,
    ms: Math.max(0, Math.round(ms)),
  };
}

export function appendRecall(home: string, session: unknown, record: RecallRecord): void {
  append(path.join(recallDir(home), `${sessionName(session)}.jsonl`), record);
}

export function dispatchFile(home: string, session: unknown): string {
  return path.join(recallDir(home), `${sessionName(session)}.dispatch.jsonl`);
}

export function saveDispatch(home: string, session: unknown, record: DispatchRecord): void {
  append(dispatchFile(home, session), record);
}

// Lead decision 2: the same query rewritten within two minutes is not
// rewritten again; its earlier block goes to the dispatching session only.
export function recentRewrite(home: string, session: unknown, sha: string, now: number = Date.now()): DispatchRecord | null {
  const records = readLines<DispatchRecord>(dispatchFile(home, session));
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r && r.rewritten === true && r.query_sha256 === sha && typeof r.ts === "number"
      && now - r.ts >= 0 && now - r.ts <= LOOP_GUARD_MS && typeof r.block === "string") return r;
  }
  return null;
}

// True when the module at moduleUrl is the process entry. Node loads the main
// module from its real path, so a script started through a symlinked directory
// matches only after realpath; under --preserve-symlinks-main the given path counts.
export function isEntryModule(moduleUrl: string, entry: string = process.argv[1] || ""): boolean {
  try {
    return moduleUrl === pathToFileURL(path.resolve(entry)).href
      || moduleUrl === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}
