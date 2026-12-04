// Only verified Agent launches and normalized child results can enter this join.
// Each slot is published as a complete file. The parent Stop claims each receipt once.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { joinKey, stateDir, validId, validSession, validToolUseId } from "./obs-handback-state.mts";
import {
  type BriefRecord, claudeListedIds, claudePages, formatBrief, joinPromotion, NO_SESSION,
  type PageEvidence, parseBrief, unjoinable, unjoinedWarning, unreadableWarning,
} from "./obs-promotion-policy.mts";

const PAGE_ID = /^\d{1,30}$/;
const RESULT_LINE = /^(\d{1,30})(?::([1-9]\d{0,3}|-):(confirmed|assumed|refuted|superseded))?$/;
const INVALID_PAGE_ID = "Kherep obs-promotion: a listed page has an unreadable identifier; check the handback by hand.";
const CACHE_UNAVAILABLE = "Kherep obs-promotion: the child result cache is unavailable; check the handback by hand.";
const UNBOUND = "Kherep obs-promotion: a child result could not be matched to its Agent dispatch; check the handback by hand.";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function runFile(home: string, session: string, child: string): string {
  // The hash also keeps case-distinct child IDs apart on case-insensitive filesystems.
  return path.join(stateDir(home), `${session}.run.${digest(child)}`);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function has(file: string): boolean {
  try { fs.lstatSync(file); return true; } catch (error) { if (missing(error)) return false; throw error; }
}

function claim(file: string): "created" | "exists" | "failed" {
  let fd: number;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "failed";
  }
  try {
    fs.closeSync(fd);
    return "created";
  } catch {
    return "failed";
  }
}

function warnUnbound(base: string, warnings: Set<string>): void {
  const outcome = claim(`${base}.warned`);
  if (outcome === "created") warnings.add(UNBOUND);
  if (outcome === "failed") warnings.add(CACHE_UNAVAILABLE);
}

function stage(base: string, slot: "bind" | "result", bytes: string): boolean {
  const file = `${base}.${slot}`;
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
    try {
      fs.linkSync(temp, file); // Exclusive publication, without an overwrite or a partial read.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (fs.readFileSync(file, "utf8") !== bytes) {
        claim(`${base}.conflict`);
        return false;
      }
    }
    return !has(`${base}.conflict`);
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(temp); } catch { /* A leftover falls under the existing 24-hour prune. */ }
  }
}

export function bindRun(home: string, sessionId: unknown, childId: unknown, toolUseId: unknown, brief: BriefRecord): boolean {
  const session = validSession(sessionId);
  const child = validId(childId);
  const tool = validToolUseId(toolUseId);
  const body = formatBrief(brief);
  return Boolean(session && child && tool && parseBrief(body) && stage(runFile(home, session, child), "bind", `${tool}\n${body}`));
}

interface Result { ids: string[]; pages: Map<string, PageEvidence> }

function readResult(raw: string, receipt: string): Result | null {
  const [key, ...lines] = raw.split("\n");
  if (!key || !validToolUseId(key) || digest(key) !== receipt || !lines.length) return null;
  const result: Result = { ids: [], pages: new Map() };
  for (const line of lines) {
    const match = RESULT_LINE.exec(line);
    if (!match) return null;
    const [, id, finding, evidence] = match;
    result.ids.push(id!);
    if (evidence) result.pages.set(id!, { finding: finding === "-" ? null : Number(finding), evidence });
  }
  return result;
}

// Callers have verified the wrote status line and that the receipt was delivered.
export function stageRunResult(home: string, sessionId: unknown, child: string | null, message: string, toolUseId?: unknown): string | null {
  const listed = claudeListedIds(message);
  const ids = listed.filter((id) => PAGE_ID.test(id));
  const pages = claudePages(message);
  const invalidId = ids.length !== listed.length ? INVALID_PAGE_ID : null;
  if (!ids.length) return invalidId;
  const session = validSession(sessionId);
  const candidates = unjoinable(ids, pages);
  if (!session || !child) {
    const warning = candidates.length ? (session ? UNBOUND : unjoinedWarning(candidates, NO_SESSION)) : null;
    return [invalidId, warning].filter(Boolean).join(" ") || null;
  }
  const rows = ids.map((id) => {
    const page = pages.get(id);
    return page ? `${id}:${page.finding ?? "-"}:${page.evidence}` : id;
  });
  const key = joinKey(toolUseId, message);
  const base = `${runFile(home, session, child)}.${digest(key)}`;
  const staged = stage(base, "result", [key, ...rows].join("\n"));
  return [invalidId, staged ? null : UNBOUND].filter(Boolean).join(" ") || null;
}

export function consumeRuns(home: string, session: string): { hits: string[]; warnings: string[] } {
  const dir = stateDir(home);
  const hits: string[] = [], warnings = new Set<string>();
  let names: Set<string>;
  try {
    names = new Set(fs.readdirSync(dir));
  } catch (error) {
    return { hits, warnings: missing(error) ? [] : [CACHE_UNAVAILABLE] };
  }
  const pending = new RegExp(`^(${session}\\.run\\.[0-9a-f]{64})\\.([0-9a-f]{64})\\.result$`);
  for (const name of names) {
    const match = pending.exec(name);
    if (!match) continue;
    const [, run, receipt] = match;
    const base = path.join(dir, `${run}.${receipt}`);
    const bindName = `${run}.bind`;
    const conflicts = [path.join(dir, `${run}.conflict`), `${base}.conflict`];
    try {
      const consumed = `${base}.consumed`;
      if (has(consumed)) continue;
      const result = readResult(fs.readFileSync(path.join(dir, name), "utf8"), receipt!);
      const conflicted = conflicts.some(has);
      if (!result || conflicted || !names.has(bindName)) {
        if (!result || conflicted || unjoinable(result.ids, result.pages).length) warnUnbound(base, warnings);
        continue;
      }
      const raw = fs.readFileSync(path.join(dir, bindName), "utf8");
      const separator = raw.indexOf("\n");
      const brief = validToolUseId(raw.slice(0, separator)) && parseBrief(raw.slice(separator + 1));
      if (!brief) {
        warnUnbound(base, warnings);
        continue;
      }
      const outcome = claim(consumed);
      if (outcome === "failed") warnings.add(CACHE_UNAVAILABLE);
      if (outcome !== "created") continue;
      if (conflicts.some(has)) {
        warnUnbound(base, warnings);
        continue;
      }
      const joined = joinPromotion(brief, result.ids, result.pages);
      hits.push(...joined.hits);
      if (joined.unreadable.length) warnings.add(unreadableWarning(joined.unreadable));
    } catch {
      warnUnbound(base, warnings);
    }
  }
  return { hits, warnings: [...warnings] };
}
