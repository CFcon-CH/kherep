import fs from "node:fs";
import path from "node:path";

import { isSessionInfo, type SessionInfo } from "../protocol.mts";
import { ensureDir, type NodePaths } from "./config.mts";
import { readJson, writeJsonAtomic } from "./inbox.mts";

// Generic runtime adapter for the intercom (issue #1156). Any agent runtime that
// can run shell commands on a host with an installed Kherep node joins through it:
// the session registers itself (kherep-node msg agent register --runtime LABEL),
// the node stores a record in agent-sessions/<session_id>.json, and the record
// is the identity proof: the environment variable KHEREP_AGENT_SESSION_ID only
// names a session, and the record decides whether that session is registered and
// fresh (fail-closed, like the Codex hook-record branch of msg-resolve.mts). The
// Bionic adapter (ADAPTER-001) is this adapter with the runtime label "bionic",
// kept as a thin alias; its records in bionic-sessions/ stay readable until the
// alias is removed (issue #1156, step 3).

// A registered session is not a task runtime: TASK_RUNTIMES stays claude|codex,
// discovery.mts never probes it, and the daemon's readiness logic ignores it.

export const AGENT_SESSION_ENV = "KHEREP_AGENT_SESSION_ID";
// The Bionic alias (ADAPTER-001, issue #1142) of this adapter, kept until issue
// #1156 step 3 removes it.
export const BIONIC_RUNTIME = "bionic";
export const BIONIC_SESSION_ENV = "KHEREP_BIONIC_SESSION_ID";
// A record is fresh (listed, and its id usable as a sender) while seen within
// this window.
export const AGENT_ACTIVE_MS = 12 * 60 * 60_000;
// Files of sessions not seen for this long are removed.
export const AGENT_RETENTION_MS = 7 * 24 * 60 * 60_000;

export interface AgentSessionRecord {
  sessionId: string; runtime: string; name: string;
  registeredAt: string; lastSeen: string; source: "adapter";
}

// Session ids name files, so only plain file-name characters are accepted.
export function isAgentSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

// Runtime labels reach the CLI and the directory listing, so only plain
// lowercase characters are accepted (issue #1156).
export function isRuntimeLabel(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(value);
}

// A display name is shown in listings, never used as a file or an address:
// any plain text up to 64 characters, without path separators or control characters.
export function isAgentName(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 64 && !/[/\\\u0000-\u001f]/.test(value);
}

// The record directory of a runtime: the Bionic adapter (ADAPTER-001) keeps its
// records in bionic-sessions/, every other runtime in agent-sessions/ (issue
// #1156). Strict: a record of the bionic runtime is only valid in
// bionic-sessions/, any other label only in agent-sessions/.
export function dirOf(paths: NodePaths, runtime: string): string {
  return runtime === BIONIC_RUNTIME ? paths.bionicSessions : paths.agentSessions;
}

const fileOf = (paths: NodePaths, runtime: string, sessionId: string): string =>
  path.join(dirOf(paths, runtime), `${sessionId}.json`);

function validRecord(record: AgentSessionRecord | null, name: string, runtime: string): boolean {
  return !!record && isAgentSessionId(record.sessionId) && `${record.sessionId}.json` === name
    && record.runtime === runtime && isAgentName(record.name) && record.source === "adapter"
    && typeof record.registeredAt === "string" && Number.isFinite(Date.parse(record.registeredAt))
    && typeof record.lastSeen === "string" && Number.isFinite(Date.parse(record.lastSeen));
}

// A record read from one directory, checked against the runtime its label
// belongs to: the label decides the directory, never the other way round.
function readInDir(paths: NodePaths, dir: string, name: string): { record: AgentSessionRecord; runtime: string } | null {
  let record: AgentSessionRecord | null = null;
  try {
    record = readJson<AgentSessionRecord>(path.join(dir, name));
  } catch {
    return null; // unreadable record: it is no identity
  }
  if (!record || !isRuntimeLabel(record.runtime) || dirOf(paths, record.runtime) !== dir) return null;
  return validRecord(record, name, record.runtime) ? { record, runtime: record.runtime } : null;
}

// The record of one session of one runtime, or null when missing or unreadable.
// Other read errors throw: a failed read is not an empty node.
export function readAgentSession(paths: NodePaths, sessionId: string, runtime: string): AgentSessionRecord | null {
  if (!isAgentSessionId(sessionId) || !isRuntimeLabel(runtime)) return null;
  const record = readJson<AgentSessionRecord>(fileOf(paths, runtime, sessionId));
  return record && record.runtime === runtime ? record : null;
}

// A record found by session id alone: the marker names a session but not its
// runtime, so both record directories are scanned, strictly (issue #1156).
export function findAgentSession(paths: NodePaths, sessionId: string): { record: AgentSessionRecord; runtime: string } | null {
  if (!isAgentSessionId(sessionId)) return null;
  for (const dir of [paths.bionicSessions, paths.agentSessions]) {
    const found = readInDir(paths, dir, `${sessionId}.json`);
    if (found) return found;
  }
  return null;
}

// Registers a session of a runtime. Idempotent while a record is fresh: the
// most recently seen fresh record of this runtime is reused and its lastSeen
// refreshed, so the address stays stable across repeated registrations.
// Otherwise a new UUIDv4 session id is created.
export function registerAgentSession(paths: NodePaths, runtime: string, name?: string, now: number = Date.now()): AgentSessionRecord {
  if (!isRuntimeLabel(runtime)) throw new Error(`runtime label "${String(runtime)}" is not a plain label`);
  const displayName = name === undefined ? runtime : name;
  if (!isAgentName(displayName)) throw new Error(`display name "${String(displayName)}" is not a plain name`);
  const dir = dirOf(paths, runtime);
  ensureDir(dir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") names = [];
    else throw error;
  }
  let fresh: AgentSessionRecord | null = null;
  for (const fileName of names.filter((n) => n.endsWith(".json"))) {
    let record: AgentSessionRecord | null = null;
    try {
      record = readJson<AgentSessionRecord>(path.join(dir, fileName));
    } catch {
      // unreadable record: it cannot be the fresh one
    }
    if (!record || !validRecord(record, fileName, runtime)) continue;
    const seen = Date.parse(record.lastSeen);
    if (seen > now + 5_000 || now - seen > AGENT_ACTIVE_MS) continue;
    if (!fresh || seen > Date.parse(fresh.lastSeen)) fresh = record;
  }
  if (fresh) {
    const updated: AgentSessionRecord = { ...fresh, lastSeen: new Date(now).toISOString() };
    writeJsonAtomic(fileOf(paths, runtime, fresh.sessionId), updated);
    return updated;
  }
  const record: AgentSessionRecord = {
    sessionId: crypto.randomUUID(), runtime, name: displayName,
    registeredAt: new Date(now).toISOString(), lastSeen: new Date(now).toISOString(), source: "adapter",
  };
  writeJsonAtomic(fileOf(paths, runtime, record.sessionId), record);
  return record;
}

// Refreshes lastSeen of an existing record. false when no valid record of
// this session exists: a heartbeat never creates or repairs a record.
export function heartbeatAgentSession(paths: NodePaths, sessionId: string, runtime: string, now: number = Date.now()): boolean {
  if (!isAgentSessionId(sessionId) || !isRuntimeLabel(runtime)) return false;
  const record = readAgentSession(paths, sessionId, runtime);
  if (!record || !validRecord(record, `${sessionId}.json`, runtime) || record.sessionId !== sessionId) return false;
  writeJsonAtomic(fileOf(paths, runtime, sessionId), { ...record, lastSeen: new Date(now).toISOString() });
  return true;
}

// Removes the record of a session. A missing file is a no-op.
export function deregisterAgentSession(paths: NodePaths, sessionId: string, runtime: string): void {
  if (isAgentSessionId(sessionId) && isRuntimeLabel(runtime)) fs.rmSync(fileOf(paths, runtime, sessionId), { force: true });
}

// A record usable as a sender: it exists, matches the id, belongs to this
// runtime, and was seen within the active window (tolerance like
// recentCodexSession). A failed read establishes no identity.
export function isAgentSessionFresh(paths: NodePaths, sessionId: string, runtime: string, now: number = Date.now()): boolean {
  try {
    const record = readAgentSession(paths, sessionId, runtime);
    return validRecord(record, `${sessionId}.json`, runtime) && record!.sessionId === sessionId
      && Date.parse(record!.lastSeen) <= now + 5_000 && now - Date.parse(record!.lastSeen) <= AGENT_ACTIVE_MS;
  } catch {
    return false;
  }
}

// All registered sessions of a runtime with their liveness, newest first.
// Includes stale records (within the retention period), so `msg agent status`
// can show what is registered even when a session has gone quiet.
export function agentSessionStatuses(paths: NodePaths, runtime: string, now: number = Date.now()):
  { sessionId: string; lastSeen: string; live: boolean }[] {
  const dir = dirOf(paths, runtime);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const statuses: { sessionId: string; lastSeen: string; live: boolean }[] = [];
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    let record: AgentSessionRecord | null = null;
    try {
      record = readJson<AgentSessionRecord>(path.join(dir, name));
    } catch {
      continue;
    }
    if (!record || !validRecord(record, name, runtime)) continue;
    const seen = Date.parse(record.lastSeen);
    statuses.push({ sessionId: record.sessionId, lastSeen: record.lastSeen,
      live: seen <= now + 5_000 && now - seen <= AGENT_ACTIVE_MS });
  }
  return statuses.sort((left, right) => Number(right.lastSeen > left.lastSeen) - Number(right.lastSeen < left.lastSeen));
}

// The sessions of a runtime seen within activeMs, as session info. Removes
// records older than the retention period. A missing directory is no sessions;
// other read errors throw, because a failed read is not an empty node.
export function listAgentSessions(paths: NodePaths, runtime: string, now: number = Date.now(), activeMs: number = AGENT_ACTIVE_MS): SessionInfo[] {
  const dir = dirOf(paths, runtime);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const sessions: SessionInfo[] = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort((left, right) => Number(left > right) - Number(left < right))) {
    const file = path.join(dir, name);
    let record: AgentSessionRecord | null = null;
    try {
      record = readJson<AgentSessionRecord>(file);
    } catch {
      // unreadable record: its file time decides below
    }
    const seen = Date.parse(record?.lastSeen ?? "") || fs.statSync(file).mtimeMs;
    if (now - seen > AGENT_RETENTION_MS) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (!validRecord(record, name, runtime) || now - seen > activeMs) continue;
    const session: SessionInfo = { sessionId: record!.sessionId, runtime,
      state: seen <= now ? "reachable-probable" : "unknown", name: record!.name,
      kind: runtime === BIONIC_RUNTIME ? "bionic" : "agent" };
    if (isSessionInfo(session)) sessions.push(session);
  }
  return sessions;
}

// Label-agnostic views (issue #1156): the marker names a session but not its
// runtime, so these scan both record directories, strictly.
export function isAgentSessionFreshAny(paths: NodePaths, sessionId: string, now: number = Date.now()): boolean {
  const found = findAgentSession(paths, sessionId);
  if (!found || found.record.sessionId !== sessionId) return false;
  const seen = Date.parse(found.record.lastSeen);
  return seen <= now + 5_000 && now - seen <= AGENT_ACTIVE_MS;
}

export function heartbeatAgentSessionAny(paths: NodePaths, sessionId: string, now: number = Date.now()): boolean {
  const found = findAgentSession(paths, sessionId);
  if (!found || found.record.sessionId !== sessionId) return false;
  writeJsonAtomic(fileOf(paths, found.runtime, sessionId), { ...found.record, lastSeen: new Date(now).toISOString() });
  return true;
}

export function deregisterAgentSessionAny(paths: NodePaths, sessionId: string): void {
  if (!isAgentSessionId(sessionId)) return;
  for (const dir of [paths.bionicSessions, paths.agentSessions]) {
    fs.rmSync(path.join(dir, `${sessionId}.json`), { force: true });
  }
}

// Every registered session of every runtime with its liveness and label,
// newest first (issue #1156).
export function agentStatusesAll(paths: NodePaths, now: number = Date.now()):
  { sessionId: string; runtime: string; lastSeen: string; live: boolean }[] {
  const statuses: { sessionId: string; runtime: string; lastSeen: string; live: boolean }[] = [];
  for (const dir of [paths.bionicSessions, paths.agentSessions]) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const found = readInDir(paths, dir, name);
      if (!found) continue;
      const seen = Date.parse(found.record.lastSeen);
      statuses.push({ sessionId: found.record.sessionId, runtime: found.runtime, lastSeen: found.record.lastSeen,
        live: seen <= now + 5_000 && now - seen <= AGENT_ACTIVE_MS });
    }
  }
  return statuses.sort((left, right) => Number(right.lastSeen > left.lastSeen) - Number(right.lastSeen < left.lastSeen));
}

// Every registered session of every runtime seen within activeMs, as session
// info; the kind follows the runtime label (bionic stays "bionic", any other
// runtime is "agent"). Removes records older than the retention period.
export function listAllAgentSessions(paths: NodePaths, now: number = Date.now(), activeMs: number = AGENT_ACTIVE_MS): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  for (const dir of [paths.bionicSessions, paths.agentSessions]) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const file = path.join(dir, name);
      let record: AgentSessionRecord | null = null;
      try {
        record = readJson<AgentSessionRecord>(file);
      } catch {
        // unreadable record: its file time decides below
      }
      const seen = Date.parse(record?.lastSeen ?? "") || fs.statSync(file).mtimeMs;
      if (now - seen > AGENT_RETENTION_MS) {
        fs.rmSync(file, { force: true });
        continue;
      }
      const found = readInDir(paths, dir, name);
      if (!found || now - seen > activeMs) continue;
      const session: SessionInfo = { sessionId: found.record.sessionId, runtime: found.runtime,
        state: seen <= now ? "reachable-probable" : "unknown", name: found.record.name,
        kind: found.runtime === BIONIC_RUNTIME ? "bionic" : "agent" };
      if (isSessionInfo(session)) sessions.push(session);
    }
  }
  return sessions.sort((left, right) => Number(left.sessionId > right.sessionId) - Number(left.sessionId < right.sessionId));
}

// ---- The Bionic alias (ADAPTER-001, issue #1142) -------------------------------
// Bionic is this adapter with the runtime label "bionic": the same records,
// the same windows, the same fail-closed identity, in bionic-sessions/. Kept
// until issue #1156 step 3 removes the alias; its records stay readable.

export const BIONIC_ACTIVE_MS = AGENT_ACTIVE_MS;
export const BIONIC_RETENTION_MS = AGENT_RETENTION_MS;
export type BionicSessionRecord = AgentSessionRecord;

export const isBionicSessionId = isAgentSessionId;

export const readBionicSession = (paths: NodePaths, sessionId: string): AgentSessionRecord | null =>
  readAgentSession(paths, sessionId, BIONIC_RUNTIME);

export const registerBionicSession = (paths: NodePaths, now: number = Date.now()): AgentSessionRecord =>
  registerAgentSession(paths, BIONIC_RUNTIME, undefined, now);

export const heartbeatBionicSession = (paths: NodePaths, sessionId: string, now: number = Date.now()): boolean =>
  heartbeatAgentSession(paths, sessionId, BIONIC_RUNTIME, now);

export const deregisterBionicSession = (paths: NodePaths, sessionId: string): void =>
  deregisterAgentSession(paths, sessionId, BIONIC_RUNTIME);

export const isBionicSessionFresh = (paths: NodePaths, sessionId: string, now: number = Date.now()): boolean =>
  isAgentSessionFresh(paths, sessionId, BIONIC_RUNTIME, now);

export const bionicSessionStatuses = (paths: NodePaths, now: number = Date.now()):
  { sessionId: string; lastSeen: string; live: boolean }[] =>
  agentSessionStatuses(paths, BIONIC_RUNTIME, now);

export const listBionicSessions = (paths: NodePaths, now: number = Date.now(), activeMs: number = AGENT_ACTIVE_MS): SessionInfo[] =>
  listAgentSessions(paths, BIONIC_RUNTIME, now, activeMs);
