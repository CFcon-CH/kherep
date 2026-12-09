import assert from "node:assert/strict";
// Shared fixture of the hook-runtime suites (issue #507, part 2). Every case
// gets its own mkdtemp "Claude home" with a hooks/ directory and a copy of this
// checkout's kherep/hook-runtime beside it, laid out as an installation: the
// runtime admits only on the hooks directory of its own home. Nothing
// under the developer's real ~/.claude is read or written. The coordination
// database is only ever opened through node:sqlite, never as a plain file.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { copyTreeDeclared } from "./copy-declare-fixture.mts";
import { initialize, openDatabase, type Opened } from "../kherep/hook-runtime/coordinator-db.mts";

export const RUNTIME = path.resolve(import.meta.dirname, "..", "kherep", "hook-runtime");
export const ENTRY = path.join(RUNTIME, "entry.mts");
const roots = new Set<string>();

export interface Home { root: string; hooks: string; db: string; runtime: string }

// This checkout's runtime into dir, each .mts source declared as an unchanged copy so coverage of the
// copy credits the original (issue #964). A caller that edits the copy afterwards must not use this.
export function copyRuntime(dir: string): void {
  copyTreeDeclared(RUNTIME, dir);
}

// declare: false for a case that alters its runtime copy afterwards; that copy then earns no coverage credit.
export function runtimeHome(prefix = "hook-runtime-", { declare = true } = {}): Home {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.add(root);
  const hooks = path.join(root, "hooks");
  fs.mkdirSync(path.join(hooks, "lib"), { recursive: true });
  const runtime = path.join(root, "kherep", "hook-runtime");
  if (declare) copyRuntime(runtime);
  else fs.cpSync(RUNTIME, runtime, { recursive: true });
  return { root, hooks, db: path.join(hooks, ".kherep-integrity", "run.sqlite"), runtime };
}

// The entry of the installation a target belongs to: the nearest ancestor with kherep/hook-runtime.
export function entryOf(target: string): string {
  for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "kherep", "hook-runtime", "entry.mts");
    if (fs.existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) return ENTRY;
  }
}

// The suites' fixed child program (hook-runtime-child.mts): a scenario name and a JSON
// data file in the home, so no test ever builds program text from its values.
export const CHILD = path.join(import.meta.dirname, "hook-runtime-child.mts");
let dataSeq = 0;
function dataFile(home: Home, data: object): string {
  const file = path.join(home.root, `child-data-${++dataSeq}.json`);
  fs.writeFileSync(file, JSON.stringify({ runtime: home.runtime, hooks: home.hooks, ...data }));
  return file;
}
export function child(home: Home, scenario: string, data: object = {}): { status: number | null; stdout: string; stderr: string } {
  const run = spawnSync(process.execPath, [CHILD, scenario, dataFile(home, data)], { encoding: "utf8", windowsHide: true });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}
export function childAsync(home: Home, scenario: string, data: object = {}): ReturnType<typeof spawn> {
  return spawn(process.execPath, [CHILD, scenario, dataFile(home, data)], { windowsHide: true });
}

// The initialization handshake owns these exact children until close drains their streams.
export function initializationMarkers(home: Home) {
  return {
    opened: path.join(home.root, "contender-opened"),
    locked: path.join(home.root, "owner-locked"),
    busy: path.join(home.root, "contender-busy"),
    release: path.join(home.root, "owner-release"),
    retry: path.join(home.root, "contender-retry"),
    cancelled: path.join(home.root, "initialization-cancelled"),
  };
}

export type InitializationMarkers = ReturnType<typeof initializationMarkers>;
interface ClosedInitializer {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

type OwnedInitializer = {
  proc: Pick<ReturnType<typeof childAsync>, "exitCode" | "signalCode" | "kill">;
  cancellationMarker: string;
  done: Promise<ClosedInitializer>;
  releaseHandlesAfterDeadline: () => string | undefined;
};

const initializerExited = ({ exitCode, signalCode }: OwnedInitializer["proc"]): boolean =>
  exitCode !== null || signalCode !== null;

export function startInitializer(home: Home, scenario: "init-hold" | "init-retry", init: InitializationMarkers): OwnedInitializer {
  const proc = childAsync(home, scenario, { init });
  let stdout = "", stderr = "";
  let error: Error | undefined;
  let closed = false;
  proc.stdout!.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  proc.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  proc.on("error", failure => { error ??= failure; });
  const done = new Promise<ClosedInitializer>(resolve => {
    proc.once("close", (status, signal) => {
      closed = true;
      resolve({ status, signal, stdout, stderr, error });
    });
  });
  return { proc, done, cancellationMarker: init.cancelled, releaseHandlesAfterDeadline() {
    if (closed) return;
    // Cleanup must not remove a database that the child could still have open.
    const retain = !initializerExited(proc);
    if (retain) roots.delete(home.root);
    proc.stdin?.destroy();
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    proc.unref();
    return retain ? home.root : undefined;
  } };
}

export async function awaitInitializationMarker(file: string, child: OwnedInitializer, signal: AbortSignal): Promise<void> {
  await until(() => signal.aborted || initializerExited(child.proc) || fs.existsSync(file));
  signal.throwIfAborted();
  assert.ok(fs.existsSync(file), "initializer did not reach its handshake");
}

export async function awaitInitializerClose(child: OwnedInitializer, signal: AbortSignal): Promise<ClosedInitializer> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("initializer wait was aborted", { cause: signal.reason }));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const result = await Promise.race([child.done, aborted]);
    if (result.error) throw new Error("initializer child failed", { cause: result.error });
    return result;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function closeInitializersWithin(children: readonly OwnedInitializer[], timeoutMs: number) {
  const deadline = new AbortController();
  const watchdog = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    const results = await Promise.allSettled(children.map(child => awaitInitializerClose(child, deadline.signal)));
    return deadline.signal.aborted ? null : results;
  } finally {
    clearTimeout(watchdog);
  }
}

const INITIALIZER_CLEANUP_MS = 5_000;

export async function stopInitializers(
  children: readonly OwnedInitializer[], timeoutMs = INITIALIZER_CLEANUP_MS, forceTimeoutMs = INITIALIZER_CLEANUP_MS,
): Promise<ClosedInitializer[]> {
  let cancellationError: unknown;
  const markers = new Set(children.filter(({ proc }) => !initializerExited(proc))
    .map(({ cancellationMarker }) => cancellationMarker));
  for (const marker of markers) {
    try { fs.writeFileSync(marker, ""); } catch (error) { cancellationError ??= error; }
  }
  const results = await closeInitializersWithin(children, timeoutMs);
  if (!results) {
    let forceError: unknown;
    for (const proc of new Set(children.map(({ proc }) => proc))) {
      if (initializerExited(proc)) continue;
      try { proc.kill("SIGKILL"); } catch (error) { forceError ??= error; }
    }
    // Wait on the original close promises so the output streams can drain.
    const forced = await closeInitializersWithin(children, forceTimeoutMs);
    const retained = forced ? [] : children.map(child => child.releaseHandlesAfterDeadline()).filter(root => root !== undefined);
    const detail = retained.length ? `; process exit unconfirmed, kept temporary home(s): ${retained.join(", ")}` : "";
    const closeError = forced?.find(result => result.status === "rejected")?.reason;
    throw new Error(`initializer children did not close before the cleanup deadline${detail}`,
      { cause: forceError ?? cancellationError ?? closeError });
  }
  if (cancellationError) throw new Error("initializer cleanup could not write its cancellation marker", { cause: cancellationError });
  return results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

export function cleanup(): void {
  for (const root of roots) {
    roots.delete(root);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

export interface Run { status: number | null; signal: string | null; stdout: string; stderr: string; ms: number }

// The entry exactly as a wired command starts it; `via` names another installation's entry.
export function entry(mode: string, target: string, args: string[] = [], input = "{}", timeout = 40_000,
  env: NodeJS.ProcessEnv = process.env, via?: Home): Run {
  const start = Date.now();
  const script = via ? path.join(via.runtime, "entry.mts") : entryOf(target);
  const run = spawnSync(process.execPath, [script, mode, target, ...args], { input, encoding: "utf8", timeout, windowsHide: true, env });
  return { status: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr, ms: Date.now() - start };
}

export function entryAsync(mode: string, target: string, args: string[] = [], input = "{}"): Promise<Run> & { pid?: number } {
  const start = Date.now();
  const child = spawn(process.execPath, [entryOf(target), mode, target, ...args], { windowsHide: true });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const done = new Promise<Run>((resolve) => child.on("close", (status, signal) =>
    resolve({ status, signal, stdout, stderr, ms: Date.now() - start }))) as Promise<Run> & { pid?: number };
  child.stdin.end(input);
  done.pid = child.pid;
  return done;
}

// A database of home with the schema, opened in this process.
export async function database(home: Home): Promise<Opened> {
  const opened = await openDatabase(home.hooks);
  initialize(opened.conn);
  return opened;
}

// Holds EXCLUSIVE on home's database in this process until the returned function is called.
export async function holdExclusive(home: Home): Promise<() => void> {
  const opened = await database(home);
  opened.conn.exec("BEGIN EXCLUSIVE");
  return () => { try { opened.conn.exec("ROLLBACK"); } catch { /* ended */ } opened.conn.close(); };
}

// One writer probe with its phases kept apart (issue #641): open, BEGIN EXCLUSIVE, ROLLBACK and close run
// in that order, each at most once. Only fixed labels and a bounded error code are kept, never error text.
export type ProbeKind = "busy" | "unavailable" | "root" | "database" | "other";
export interface ProbeError { kind: ProbeKind; errcode?: number }
export interface WriterProbe {
  ok: boolean; retryable: boolean; phase?: "open" | "begin" | "rollback"; error?: ProbeError;
  acquired: boolean; rolledBack: boolean; close: "not-returned" | "ok" | "error"; closeError?: ProbeError;
}
export type Opener = (dir: string) => Promise<{ conn: { exec(sql: string): void; close(): void } }>;

const KINDS: readonly ProbeKind[] = ["busy", "unavailable", "root", "database"];
function probeError(error: unknown): ProbeError {
  const { kherepKind, errcode } = Object(error) as { kherepKind?: unknown; errcode?: unknown };
  const kind = KINDS.find((known) => known === kherepKind) ?? "other";
  return typeof errcode === "number" && Number.isInteger(errcode) && errcode >= 0 && errcode <= 0xffff ? { kind, errcode } : { kind };
}
// SQLITE_BUSY (5) or SQLITE_LOCKED (6), extended codes included, as coordinator-db.mts classifies them.
const busyCode = (error?: ProbeError): boolean => error?.errcode !== undefined && [5, 6].includes(error.errcode & 0xff);

// A busy refusal of the open, or a busy BEGIN whose connection closed, is contention; nothing else is.
export async function probeWriter(home: Home, open: Opener = openDatabase): Promise<WriterProbe> {
  const probe: WriterProbe = { ok: false, retryable: false, acquired: false, rolledBack: false, close: "not-returned" };
  const failed = (phase: WriterProbe["phase"], error: unknown): void => { probe.phase = phase; probe.error = probeError(error); };
  let conn: Awaited<ReturnType<Opener>>["conn"];
  try { ({ conn } = await open(home.hooks)); } catch (error) {
    failed("open", error);
    probe.retryable = probe.error!.kind === "busy";
    return probe;
  }
  try { conn.exec("BEGIN EXCLUSIVE"); probe.acquired = true; } catch (error) { failed("begin", error); }
  if (probe.acquired) try { conn.exec("ROLLBACK"); probe.rolledBack = true; } catch (error) { failed("rollback", error); }
  try { conn.close(); probe.close = "ok"; } catch (error) { probe.close = "error"; probe.closeError = probeError(error); }
  probe.ok = probe.rolledBack && probe.close === "ok";
  probe.retryable = probe.phase === "begin" && probe.close === "ok" && (probe.error!.kind === "busy" || busyCode(probe.error));
  return probe;
}

const errorText = (error?: ProbeError): string => (error ? `${error.kind}${error.errcode === undefined ? "" : `/${error.errcode}`}` : "none");
export const describeProbe = (probe: WriterProbe): string => `phase=${probe.phase ?? "none"} error=${errorText(probe.error)} `
  + `acquired=${probe.acquired} rolledBack=${probe.rolledBack} close=${probe.close} closeError=${errorText(probe.closeError)}`;

// true when a writer could take the database right now; a failed close still rejects, with fixed text only.
export async function writerFree(home: Home, open?: Opener): Promise<boolean> {
  const probe = await probeWriter(home, open);
  if (probe.close === "error") throw new Error(`writerFree: close failed (${describeProbe(probe)})`);
  return probe.ok;
}

// A fixture-only opener: records each step as it runs and throws where `fail` names an error.
export type Step = "open" | "begin" | "rollback" | "close";
export function fakeOpener(fail: Partial<Record<Step, unknown>>, events: string[] = []): Opener {
  const step = (event: string, name: Step): void => { events.push(event); if (name in fail) throw fail[name]; };
  return async () => {
    step("open", "open");
    return { conn: { exec: (sql: string) => step(sql, sql === "ROLLBACK" ? "rollback" : "begin"), close: () => step("close", "close") } };
  };
}

export const until = async (check: () => boolean, ms = 10_000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return check();
};

// pid 0 would signal this process group and always report alive (issue #565): no process id is an error here.
export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`alive(${pid}): not a process id`);
  try { process.kill(pid, 0); return true; } catch { return false; }
}
