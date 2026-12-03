import type { SessionContinueArgs, SessionStopArgs } from "../protocol-tasks.mts";
import {
  codexEnv, codexFiles, detachCodex, resumeArgs, spawnCodex, startArgs, stillRuns, type CodexFiles,
} from "./codex-process.mts";
import { readEvents, readExit } from "./codex-output.mts";
import { findCodex } from "./codex-binary.mts";
import { intercomMcpOverrides } from "./codex-mcp.mts";
import { reapDescendants } from "./codex-reap.mts";
import { STOP_NOT_CONFIRMED, terminate } from "./codex-stop.mts";
import { ensureDir, type NodePaths } from "./config.mts";
import { permanentFallbackFailure } from "./delivery-failure.mts";
import { getMessage, markDelivered, markRefused, markRetry } from "./inbox.mts";
import { notReady } from "./runtime-readiness.mts";
import { continueServiceAdmission, retainServiceAdmission, type ServiceAdmission } from "./service-drain.mts";
import { taskCommand } from "./session-command.mts";
import type { RunnerDeps } from "./session-runner.mts";
import { overLimit, refuse, trim } from "./task-admission.mts";
import { isActive, queueReport, readTask, writeTask, type CodexStopIntent, type TaskRecord } from "./task-records.mts";
import { frameFollowUp, resolveCwd } from "./task-prompt.mts";

// Starts, continues and stops Codex tasks (issue #63; the watch round is
// codex-watch.mts) with the same admission, limits and framing as Claude tasks
// (session-runner.mts). The
// task's session id is the Codex thread_id; its process is known by pid and
// start time. States: started once the process runs, done when it ended after
// turn.completed (exit 0 when this daemon saw the exit), failed otherwise,
// stopped by the operator or at the max runtime. A run started for peer
// messages (codex-wake.mts) keeps the task's state and settles its offers.

export const MAX_RUNTIME_REASON = "max runtime reached";
export const OPERATOR_STOP_REASON = "stopped by the operator";
export const OWNER_STOP_REASON = "stopped by task owner";
export const IDENTITY_UNKNOWN = "process identity unknown";
const POLL_MS = 100;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
export const sessionOf = (record: TaskRecord) => (record.sessionId ? { sessionId: record.sessionId } : {});

export function codexStopIntent(reason: string | undefined): CodexStopIntent | undefined {
  if (reason === MAX_RUNTIME_REASON || reason === OPERATOR_STOP_REASON || reason === OWNER_STOP_REASON) return reason;
}

type CodexRun = Pick<TaskRecord, "taskId" | "pid" | "pidStart">;

export function readCodexRun(paths: NodePaths, run: CodexRun): TaskRecord | null {
  const record = readTask(paths, run.taskId);
  return record?.runtime === "codex" && record.pid === run.pid && record.pidStart === run.pidStart ? record : null;
}

// A concurrent watch round must give a live stop a chance to confirm the tree.
// The persisted intent survives when the daemon cannot finish that attempt.
const stopsInProgress = new Set<string>();
const stopKey = (paths: NodePaths, taskId: string): string => `${paths.tasks}/${taskId}`;
export const codexStopInProgress = (paths: NodePaths, taskId: string): boolean => stopsInProgress.has(stopKey(paths, taskId));

export type RunArgs = (files: CodexFiles, outbox: string) => string[];

// Spawns codex for the record, with the outbox as its one extra writable root,
// the session named in its environment and the prompt on stdin, and records
// pid and start time. Rejects when it cannot start.
export async function spawnRun(
  deps: RunnerDeps, record: TaskRecord, args: RunArgs, prompt: string, admission?: ServiceAdmission,
): Promise<TaskRecord> {
  return continueServiceAdmission(deps.paths, admission, (active) => spawnAdmitted(deps, record, args, prompt, active), deps.serviceOwner);
}

async function spawnAdmitted(
  deps: RunnerDeps, record: TaskRecord, args: RunArgs, prompt: string, admission: ServiceAdmission,
): Promise<TaskRecord> {
  const codex = deps.codex ?? {};
  const files = codexFiles(deps.paths, record.taskId);
  const file = (codex.findCodex ?? findCodex)();
  if (!file) throw new Error("codex is not installed on this node");
  ensureDir(deps.paths.outbox);
  const intercom = record.local === "intercom";
  const detached = detachCodex(codex.platform ?? process.platform, intercom);
  const { pid, pidStart } = await spawnCodex(codex, file, [...(intercom ? await mcpOff(deps, record, admission) : []), ...args(files, deps.paths.outbox)], record.cwd, files,
    codexEnv(deps.paths, record.sessionId ?? record.name), prompt, detached);
  const now = deps.now?.() ?? Date.now();
  return writeTask(deps.paths, { ...record, pid, pidStart, descendants: undefined, codexStopIntent: undefined,
    awaitingProgressSince: new Date(now).toISOString() }, now);
}

// Issue #119: an intercom run keeps the user's Codex config but not its MCP
// servers (codex-mcp.mts). Without a list it starts as before, logged.
async function mcpOff(deps: RunnerDeps, record: TaskRecord, admission: ServiceAdmission): Promise<string[]> {
  const codex = deps.codex ?? {};
  const found = await intercomMcpOverrides({ ...codex, onUnconfirmedShutdown: () => {
    retainServiceAdmission(admission);
    codex.onUnconfirmedShutdown?.();
  } }, deps.now?.());
  if ("reason" in found) {
    deps.log?.(`kherep-node: task ${record.taskId}: MCP servers left as configured: ${found.reason}`);
    return [];
  }
  if (found.unnamed > 0) deps.log?.(`kherep-node: task ${record.taskId}: ${found.unnamed} MCP server(s) without a bare name stay enabled`);
  return found.args;
}

// spawnRun, then up to startWaitMs for thread.started (or the process's end)
// when the thread is not known yet. A start error fails the task.
async function launch(
  deps: RunnerDeps, record: TaskRecord, args: RunArgs, prompt: string, admission?: ServiceAdmission,
): Promise<TaskRecord> {
  const codex = deps.codex ?? {};
  const files = codexFiles(deps.paths, record.taskId);
  let saved: TaskRecord;
  try {
    saved = await spawnRun(deps, record, args, prompt, admission);
  } catch (error) {
    const message = String((error as Error).message);
    writeTask(deps.paths, { ...record, state: "failed", reason: trim(message) });
    return refuse(deps, record.taskId, message);
  }
  const until = Date.now() + (codex.startWaitMs ?? 15_000);
  let events = readEvents(files);
  while (!saved.sessionId && !events.threadId && Date.now() < until && readExit(files) === null) {
    await sleep(POLL_MS);
    events = readEvents(files);
  }
  if (!saved.sessionId && events.threadId) saved = writeTask(deps.paths, { ...saved, sessionId: events.threadId }, deps.now?.());
  queueReport(deps.paths, { taskId: saved.taskId, state: "started", ...sessionOf(saved) });
  return saved;
}

export async function startCodex(
  deps: RunnerDeps, record: TaskRecord, prompt: string, admission?: ServiceAdmission,
): Promise<{ taskId: string; state: string; sessionId?: string }> {
  const saved = await launch(deps, record, (files, outbox) => startArgs(record.cwd, record.permissionMode, files, outbox), prompt, admission);
  return { taskId: saved.taskId, state: saved.state, ...sessionOf(saved) };
}

// Only a task whose thread is known and whose process has ended.
export async function continueCodex(
  args: SessionContinueArgs, deps: RunnerDeps, admission?: ServiceAdmission,
): Promise<{ taskId: string; state: string }> {
  const record = readTask(deps.paths, args.taskId)!;
  if (!deps.policy.sessions?.enabled) throw new Error("sessions are not enabled on this node");
  if (!deps.policy.sessions.runtimes.includes("codex")) throw new Error("runtime codex is not supported on this node yet");
  if (!record.sessionId) throw new Error("the task's session id is not known yet");
  if (record.state === "started" || record.state === "running" || record.running || await stillRuns(deps.codex ?? {}, record.pid, record.pidStart)) {
    throw new Error("the task's session is still running");
  }
  const now = deps.now?.() ?? Date.now();
  const limit = overLimit(deps, now, args.taskId);
  if (limit) throw new Error(limit);
  const threadId = record.sessionId;
  // Again: the directory may have been swapped for a link out of the roots since the start.
  const cwd = resolveCwd(deps.policy.sessions, record.cwd, deps.realpath);
  if (!cwd.ok) throw new Error(cwd.reason);
  const blocked = await notReady(deps.readiness, "codex");
  if (blocked) throw new Error(blocked);
  const prompt = frameFollowUp(args.taskId, args.prompt, deps.cli ?? taskCommand(deps.paths, { platform: deps.platform }), "codex");
  const { operatorStoppedAt: _operatorStoppedAt, taskControlRecoveryRunVersion: _taskControlRecoveryRunVersion, ...resumable } = record;
  const restarted: TaskRecord = { ...resumable, cwd: cwd.cwd, state: "started", reason: undefined, pid: undefined, pidStart: undefined,
    deadline: new Date(now + deps.policy.sessions.maxRuntimeMinutes * 60_000).toISOString() };
  const saved = await launch(deps, restarted, (files, outbox) => resumeArgs(threadId, record.permissionMode, files, outbox), prompt, admission);
  return { taskId: saved.taskId, state: saved.state };
}

// Ends the process after the identity check (terminate). A task that already
// reported done, or whose run was one for peer messages (running), keeps its
// reported state and sends no report; only the process ends.
// ended: the reported state, failed for a run without progress (issue #197).
export async function stopCodex(args: SessionStopArgs, deps: RunnerDeps, reason: string,
  operatorStop = reason === OPERATOR_STOP_REASON, ended: "stopped" | "failed" = "stopped",
  measuredRun?: TaskRecord): Promise<{ taskId: string; state: string }> {
  const changed = "task run changed while stop was in progress";
  let record = measuredRun ? readCodexRun(deps.paths, measuredRun) : readTask(deps.paths, args.taskId);
  if (!record || (measuredRun && isActive(measuredRun) && !isActive(record))) throw new Error(changed);
  const now = deps.now?.() ?? Date.now();
  if (operatorStop && record.operatorStoppedAt === undefined) {
    record = writeTask(deps.paths, { ...record, operatorStoppedAt: new Date(now).toISOString() }, now);
  }
  const captured = record;
  const key = stopKey(deps.paths, record.taskId);
  if (stopsInProgress.has(key)) throw new Error("a process tree stop is already in progress");
  const intent = ended === "stopped" ? codexStopIntent(reason) : undefined;
  const remember = intent && (() => {
    const current = readCodexRun(deps.paths, captured);
    if (!current || (isActive(captured) && !isActive(current))) throw new Error(changed);
    if (isActive(current) && codexStopIntent(current.codexStopIntent) === undefined) {
      writeTask(deps.paths, { ...current, codexStopIntent: intent }, now);
    }
  });
  // A caller already measured this exact run live. Keep its intent if the
  // root's exit is recorded before the stop can capture the tree.
  if (measuredRun) remember?.();
  const exited = readExit(codexFiles(deps.paths, record.taskId)) !== null;
  const requireConfirmation = measuredRun !== undefined || codexStopIntent(record.codexStopIntent) !== undefined;
  let fresh = record;
  if (!exited) {
    if (record.pid === undefined) throw new Error("the task's process is not known");
    stopsInProgress.add(key);
    try {
      await terminate(deps.codex ?? {}, record.pid, record.pidStart, { requireCapture: requireConfirmation, onLive: remember });
    } finally {
      stopsInProgress.delete(key);
    }
    // Termination yields to another daemon lane. Reread before touching task,
    // inbox or report state, and bind every mutation to the captured process.
    const current = readCodexRun(deps.paths, captured);
    if (!current || captured.pidStart === undefined) throw new Error(changed);
    if (isActive(captured) && !isActive(current)) return { taskId: current.taskId, state: current.state };
    fresh = current;
  } else {
    if (requireConfirmation) throw new Error(STOP_NOT_CONFIRMED);
    // Issue #233: the root ended on its own; its recorded descendants may not.
    reapDescendants(deps.codex ?? {}, record, deps.log ?? (() => {}));
  }
  settleOffered(deps, fresh, false);
  const keep = fresh.state === "done" || fresh.running === true;
  const marker = operatorStop && fresh.operatorStoppedAt === undefined ? { operatorStoppedAt: record.operatorStoppedAt } : {};
  const saved = writeTask(deps.paths, { ...fresh, ...marker, ...(keep ? {} : { state: ended, reason }),
    running: undefined, offered: undefined, awaitingProgressSince: undefined, descendants: undefined, codexStopIntent: undefined }, now);
  if (!keep) queueReport(deps.paths, { taskId: saved.taskId, state: ended, reason, ...sessionOf(saved) });
  return { taskId: saved.taskId, state: saved.state };
}

// The messages a run carried: delivered when it completed its turn, otherwise
// offered again later within the offer limits (deliver-core.mts).
export function settleOffered(deps: RunnerDeps, record: TaskRecord, completed: boolean, reason?: string): void {
  for (const id of record.offered ?? []) {
    const message = getMessage(deps.paths.inbox, id);
    if (message?.state !== "offered") continue;
    const failure = permanentFallbackFailure(record, message, reason);
    if (completed) markDelivered(deps.paths.inbox, id);
    else if (failure) markRefused(deps.paths.inbox, id, failure);
    else markRetry(deps.paths.inbox, id);
  }
}

// Issue #119: the messages a new intercom run carries (closed-resume.mts
// startIntercom) settle like those of a message run, when the watch round sees
// it end. A run that ended before they were adopted settles them at once.
export function adoptOffered(deps: RunnerDeps, taskId: string, ids: string[]): void {
  const record = readTask(deps.paths, taskId);
  if (!record || ids.length === 0) return;
  if (isActive(record)) writeTask(deps.paths, { ...record, offered: [...(record.offered ?? []), ...ids] }, deps.now?.());
  else settleOffered(deps, { ...record, offered: ids }, record.state === "done", record.reason);
}
