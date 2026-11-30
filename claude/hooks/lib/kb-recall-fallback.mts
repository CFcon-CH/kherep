// Issue #1031, lead decision 2, fallback path. Used only when DISPATCH_DELIVERY
// (lib/kb-recall-gate.mts) is "subagentStart": the dispatch hook then leaves the
// brief unchanged and records its block as pending in
// <claude-home>/.cache/kb-recall/<session>.dispatch.jsonl; a SubagentStart hook
// hands it to the subagent as additionalContext. That hook is NOT wired yet; it
// is wired only if the live spike shows auto mode denying or re-issuing an
// Agent call because of the rewrite.
//
// SubagentStart input carries agent_id and agent_type, no brief and no
// tool_use_id, so the mapping record -> subagent is by agent type and age. With
// more than one pending record of that type younger than 60 s it is a guess,
// and nothing is delivered: the dispatching session's additionalContext stays
// the only carrier. Two subagents of one type starting at the same instant
// against a single pending record can both claim it (no lock): accepted.
import { dispatchFile, readLines, saveDispatch, sessionName, type DispatchRecord } from "./kb-recall-log.mts";

export const PENDING_MS = 60_000;

export interface SubagentStartPayload {
  session_id?: unknown;
  agent_id?: unknown;
  agent_type?: unknown;
  [key: string]: unknown;
}

// The block for this subagent, or "" when there is none or it is ambiguous.
// Claiming appends a record, so a record is delivered once.
export function claimPending(payload: SubagentStartPayload, home: string, now: number = Date.now()): string {
  if (!payload || typeof payload !== "object") return "";
  const agent = typeof payload.agent_type === "string" ? payload.agent_type : "";
  if (!agent || sessionName(payload.session_id) === "unknown") return "";
  const records = readLines<DispatchRecord>(dispatchFile(home, payload.session_id));
  const claimed = new Set(records.filter((r) => r && typeof r.claim === "string").map((r) => r.claim));
  const pending = records.filter((r) => r && r.rewritten === false && !r.claim && r.agent === agent
    && typeof r.ts === "number" && now - r.ts >= 0 && now - r.ts <= PENDING_MS
    && typeof r.tool_use_id === "string" && !claimed.has(r.tool_use_id) && typeof r.block === "string");
  if (pending.length !== 1) return "";
  const record = pending[0]!;
  saveDispatch(home, payload.session_id, {
    ts: now, query_sha256: record.query_sha256, tool_use_id: null, agent, block: "", rewritten: false, claim: record.tool_use_id!,
  });
  return record.block;
}
