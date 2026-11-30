// Issues #1031 and #1039. The SubagentStart delivery of the dispatch recall,
// the default since #1039 (DISPATCH_DELIVERY in lib/kb-recall-gate.mts): the
// dispatch hook leaves the brief unchanged and records its block as pending in
// <claude-home>/.cache/kb-recall/<session>.dispatch.jsonl; kb-recall-subagent.mts
// (SubagentStart) hands it to the started subagent as additionalContext.
//
// SubagentStart input carries agent_id and agent_type, no brief and no
// tool_use_id (hooks reference), so the mapping record -> subagent is by agent
// type and order: each start takes the oldest unclaimed record of its type
// younger than 60 s, ordered by the dispatch hook's start time (the order of the
// Agent calls; the record's ts is written after the search). Parallel dispatches
// of one type therefore get one block each. That the harness starts them in the
// order their PreToolUse hooks started is UNKNOWN: two briefs of one type whose
// hooks overlap can swap blocks, and a record whose dispatch never starts (a
// guard or auto-mode deny) goes to the next start of its type. A claim is an
// exclusive-create marker file per tool_use_id, so two subagents starting at
// once never take the same record.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { dispatchFile, readLines, recallDir, sessionName, type DispatchRecord } from "./kb-recall-log.mts";

export const PENDING_MS = 60_000;

export interface SubagentStartPayload {
  session_id?: unknown;
  agent_id?: unknown;
  agent_type?: unknown;
  [key: string]: unknown;
}

const orderOf = (r: DispatchRecord): number => (typeof r.started === "number" ? r.started : r.ts);

// True when this process created the marker; false when another one did or the
// marker cannot be written (then nothing is delivered rather than twice).
function claim(home: string, session: string, toolUseId: string): boolean {
  const dir = path.join(recallDir(home), `${session}.claims`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, createHash("sha256").update(toolUseId, "utf8").digest("hex")), "", { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

// The block for this subagent, or "" when no unclaimed record of its type is pending.
export function claimPending(payload: SubagentStartPayload, home: string, now: number = Date.now()): string {
  if (!payload || typeof payload !== "object") return "";
  const agent = typeof payload.agent_type === "string" ? payload.agent_type : "";
  const session = sessionName(payload.session_id);
  if (!agent || session === "unknown") return "";
  const pending = readLines<DispatchRecord>(dispatchFile(home, payload.session_id))
    .map((record, index) => ({ record, index }))
    .filter(({ record: r }) => r && r.rewritten === false && !r.claim && r.agent === agent
      && typeof r.ts === "number" && now - r.ts >= 0 && now - r.ts <= PENDING_MS
      && typeof r.tool_use_id === "string" && typeof r.block === "string" && r.block !== "")
    .sort((a, b) => orderOf(a.record) - orderOf(b.record) || a.index - b.index);
  for (const { record } of pending) {
    if (claim(home, session, record.tool_use_id!)) return record.block;
  }
  return "";
}
