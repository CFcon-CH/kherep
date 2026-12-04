import fs from "node:fs";
import path from "node:path";

import { isSessionInfo, type SessionInfo } from "../protocol.mts";
import { ensureDir, type NodePaths } from "./config.mts";
import { readJson, writeJsonAtomic } from "./inbox.mts";

// Bionic session adapter (ADAPTER-001). LM Studio Bionic has no hook
// mechanism like Claude Code's delivery hook or Codex's hooks, so a Bionic
// session cannot prove its identity through a hook record. Instead the
// session registers itself through the msg CLI (`kherep-node msg bionic
// register`), and the node stores a record in bionic-sessions/<session_id>.json.
// The record is the identity proof: the environment variable
// KHEREP_BIONIC_SESSION_ID only names a session, and the record decides
// whether that session is registered and fresh (fail-closed, like the Codex
// hook-record branch of msg-resolve.mts).
//
// Bionic is a Director, not a task runtime: TASK_RUNTIMES stays claude|codex,
// discovery.mts never probes it, and the daemon's readiness logic ignores it.

export const BIONIC_RUNTIME = "bionic";
export const BIONIC_SESSION_ENV = "KHEREP_BIONIC_SESSION_ID";
// A record is fresh (listed, and its id usable as a sender) while seen within
// this window.
export const BIONIC_ACTIVE_MS = 12 * 60 * 60_000;
// Files of sessions not seen for this long are removed.
export const BIONIC_RETENTION_MS = 7 * 24 * 60 * 60_000;

export interface BionicSessionRecord {
  sessionId: string; runtime: typeof BIONIC_RUNTIME; name: "bionic";
  registeredAt: string; lastSeen: string; source: "adapter";
}

// Session ids name files, so only plain file-name characters are accepted.
export function isBionicSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

const fileOf = (paths: NodePaths, sessionId: string): string => path.join(paths.bionicSessions, `${sessionId}.json`);

function validRecord(record: BionicSessionRecord | null, name: string): boolean {
  return !!record && isBionicSessionId(record.sessionId) && `${record.sessionId}.json` === name
    && record.runtime === BIONIC_RUNTIME && record.name === "bionic" && record.source === "adapter"
    && typeof record.registeredAt === "string" && Number.isFinite(Date.parse(record.registeredAt))
    && typeof record.lastSeen === "string" && Number.isFinite(Date.parse(record.lastSeen));
}

// The record of one Bionic session, or null when missing or unreadable.
// Other read errors throw: a failed read is not an empty node.
export function readBionicSession(paths: NodePaths, sessionId: string): BionicSessionRecord | null {
  if (!isBionicSessionId(sessionId)) return null;
  return readJson<BionicSessionRecord>(fileOf(paths, sessionId));
}

// Registers a Bionic session. Idempotent while a record is fresh: the most
// recently seen fresh record is reused and its lastSeen refreshed, so the
// name "bionic" stays unambiguous and the address stable across repeated
// registrations. Otherwise a new UUIDv4 session id is created.
export function registerBionicSession(paths: NodePaths, now: number = Date.now()): BionicSessionRecord {
  ensureDir(paths.bionicSessions);
  let names: string[];
  try {
    names = fs.readdirSync(paths.bionicSessions);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") names = [];
    else throw error;
  }
  let fresh: BionicSessionRecord | null = null;
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    let record: BionicSessionRecord | null = null;
    try {
      record = readJson<BionicSessionRecord>(path.join(paths.bionicSessions, name));
    } catch {
      // unreadable record: it cannot be the fresh one
    }
    if (!record || !validRecord(record, name)) continue;
    const seen = Date.parse(record.lastSeen);
    if (seen > now + 5_000 || now - seen > BIONIC_ACTIVE_MS) continue;
    if (!fresh || seen > Date.parse(fresh.lastSeen)) fresh = record;
  }
  if (fresh) {
    const updated: BionicSessionRecord = { ...fresh, lastSeen: new Date(now).toISOString() };
    writeJsonAtomic(fileOf(paths, fresh.sessionId), updated);
    return updated;
  }
  const record: BionicSessionRecord = {
    sessionId: crypto.randomUUID(), runtime: BIONIC_RUNTIME, name: "bionic",
    registeredAt: new Date(now).toISOString(), lastSeen: new Date(now).toISOString(), source: "adapter",
  };
  writeJsonAtomic(fileOf(paths, record.sessionId), record);
  return record;
}

// Refreshes lastSeen of an existing record. false when no valid record of
// this session exists: a heartbeat never creates or repairs a record.
export function heartbeatBionicSession(paths: NodePaths, sessionId: string, now: number = Date.now()): boolean {
  if (!isBionicSessionId(sessionId)) return false;
  const record = readBionicSession(paths, sessionId);
  if (!record || !validRecord(record, `${sessionId}.json`) || record.sessionId !== sessionId) return false;
  writeJsonAtomic(fileOf(paths, sessionId), { ...record, lastSeen: new Date(now).toISOString() });
  return true;
}

// Removes the record of a Bionic session. A missing file is a no-op.
export function deregisterBionicSession(paths: NodePaths, sessionId: string): void {
  if (isBionicSessionId(sessionId)) fs.rmSync(fileOf(paths, sessionId), { force: true });
}

// A record usable as a sender: it exists, matches the id, is a bionic record,
// and was seen within the active window (tolerance like recentCodexSession).
// A failed read establishes no identity.
export function isBionicSessionFresh(paths: NodePaths, sessionId: string, now: number = Date.now()): boolean {
  try {
    const record = readBionicSession(paths, sessionId);
    return validRecord(record, `${sessionId}.json`) && record!.sessionId === sessionId
      && Date.parse(record!.lastSeen) <= now + 5_000 && now - Date.parse(record!.lastSeen) <= BIONIC_ACTIVE_MS;
  } catch {
    return false;
  }
}

// All registered Bionic sessions with their liveness, newest first. Includes
// stale records (within the retention period), so `msg bionic status` can show
// what is registered even when a session has gone quiet. Unreadable and
// malformed records are skipped, like in listBionicSessions.
export function bionicSessionStatuses(paths: NodePaths, now: number = Date.now()): { sessionId: string; lastSeen: string; live: boolean }[] {
  let names: string[];
  try {
    names = fs.readdirSync(paths.bionicSessions);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const statuses: { sessionId: string; lastSeen: string; live: boolean }[] = [];
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    let record: BionicSessionRecord | null = null;
    try {
      record = readJson<BionicSessionRecord>(path.join(paths.bionicSessions, name));
    } catch {
      continue;
    }
    if (!record || !validRecord(record, name)) continue;
    const seen = Date.parse(record.lastSeen);
    statuses.push({ sessionId: record.sessionId, lastSeen: record.lastSeen,
      live: seen <= now + 5_000 && now - seen <= BIONIC_ACTIVE_MS });
  }
  return statuses.sort((left, right) => Number(right.lastSeen > left.lastSeen) - Number(right.lastSeen < left.lastSeen));
}

// The Bionic sessions seen within activeMs, as session info. Removes records
// older than the retention period. A missing directory is no sessions; other
// read errors throw, because a failed read is not an empty node.
export function listBionicSessions(paths: NodePaths, now: number = Date.now(), activeMs: number = BIONIC_ACTIVE_MS): SessionInfo[] {
  let names: string[];
  try {
    names = fs.readdirSync(paths.bionicSessions);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const sessions: SessionInfo[] = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort((left, right) => Number(left > right) - Number(left < right))) {
    const file = path.join(paths.bionicSessions, name);
    let record: BionicSessionRecord | null = null;
    try {
      record = readJson<BionicSessionRecord>(file);
    } catch {
      // unreadable record: its file time decides below
    }
    const seen = Date.parse(record?.lastSeen ?? "") || fs.statSync(file).mtimeMs;
    if (now - seen > BIONIC_RETENTION_MS) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (!validRecord(record, name) || now - seen > activeMs) continue;
    const session: SessionInfo = { sessionId: record!.sessionId, runtime: BIONIC_RUNTIME,
      state: seen <= now ? "reachable-probable" : "unknown", name: record!.name, kind: "bionic" };
    if (isSessionInfo(session)) sessions.push(session);
  }
  return sessions;
}
