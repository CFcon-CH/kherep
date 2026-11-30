// Issue #1031. One knowledge-space search through the installed Claude broker,
// bounded in time, as a typed result. The broker is spawned, never imported: it
// lives in <workspace>/tools outside the repaired hooks tree, its CLI is the
// installed and permission-listed interface, and a separate process is the
// only thing a hard kill can end.
//
//   node <workspace>/tools/atl-confluence-ccoder.mts search --space <key> --query <q> --limit 5
//
// Argument array, no shell. The broker reads a value after --query as a value
// unless the whole token looks like a flag (--word), which a non-banal query
// never is (one token is banal). Verdict, all parts must agree:
//   exit 0 + "status: hit" + >= 1 hit line  -> hits
//   exit 1 + "status: no match"             -> verified empty
//   anything else                           -> unavailable, reason from stderr
//
// POSIX: the broker starts its ranking child detached (own process group), so
// killing the broker's group can orphan that child for its own bounded run
// (lead decision 7, accepted and documented in docs/HOOKS.md).
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { backendLabel, oneLine, type RecallHit, type RecallResult } from "./kb-recall-format.mts";
import { brokerPath, spaceKeyFrom } from "./research-evidence.mts";

export const HOOK_TIMEOUT_MS = 30_000;
export const SAFETY_MARGIN_MS = 5_000;
export const SEARCH_CAP_MS = 15_000;
const MIN_SEARCH_MS = 1_000;
const OUTPUT_CAP = 256 * 1024;
// = kherep/hook-runtime/entry.mts: a reader's deadline is START + 600_000; a test pins both.
export const READER_WINDOW_MS = 600_000;

interface Capability { mode?: unknown; deadline?: unknown; release?: unknown }
const capability = (): Capability | undefined =>
  (globalThis as Record<symbol, unknown>)[Symbol.for("kherep.hook-runtime")] as Capability | undefined;

// When the entry process started: the reader capability's deadline minus its
// window, else this process's own start (a main run without the entry).
export function entryStart(cap: Capability | undefined = capability(), fallback: number = performance.timeOrigin): number {
  if (cap && cap.mode === "reader" && typeof cap.deadline === "number" && Number.isFinite(cap.deadline)) {
    return cap.deadline - READER_WINDOW_MS;
  }
  return fallback;
}

// Lead decision 5, the guard-dispatch rule: hook timeout 30 s, 5 s margin from
// the entry start, search budget = min(15 s, what remains).
export function searchBudget(start: number, now: number = Date.now()): number {
  return Math.max(0, Math.min(SEARCH_CAP_MS, start + HOOK_TIMEOUT_MS - SAFETY_MARGIN_MS - now));
}

// A reader holds a read transaction for its life; a 15 s search would starve
// the integrity writer. Called after every import is loaded. A missing
// capability (a main run without the entry) is fine.
export function releaseReader(cap: Capability | undefined = capability()): void {
  try {
    if (cap && cap.mode === "reader" && typeof cap.release === "function") (cap.release as () => void)();
  } catch {
    // Releasing early is an optimisation; failing to is never an error here.
  }
}

export interface SearchOptions {
  workspace: string;
  query: string;
  budgetMs: number;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

interface ChildRun { code: number | null; stdout: string; stderr: string; timedOut: boolean; failed: boolean }

const unavailable = (reason: string, trace: string | null = null): RecallResult => ({ outcome: "unavailable", reason, trace });

function killTree(pid: number | undefined, platform: NodeJS.Platform): void {
  if (!pid) return;
  try {
    if (platform === "win32") {
      const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
      spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 3000 });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

function runChild(args: string[], o: SearchOptions, platform: NodeJS.Platform): Promise<ChildRun> {
  return new Promise((resolve) => {
    let stdout = "", stderr = "", done = false;
    const finish = (run: Omit<ChildRun, "stdout" | "stderr">) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ...run, stdout, stderr });
    };
    const child = nodeSpawn(process.execPath, args, {
      // The marker gives the local backend its recall deadline (issue #1028).
      env: { ...(o.env ?? process.env), KHEREP_SEMANTIC_CONTEXT: "recall" }, windowsHide: true, detached: platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
    });
    // After the kill nothing of the child may keep this hook alive: a process that
    // inherited a pipe end would otherwise hold the hook past its own deadline.
    const timer = setTimeout(() => {
      killTree(child.pid, platform);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish({ code: null, timedOut: true, failed: false });
    }, o.budgetMs);
    child.stdout!.on("data", (chunk: Buffer) => { if (stdout.length < OUTPUT_CAP) stdout += chunk.toString("utf8"); });
    child.stderr!.on("data", (chunk: Buffer) => { if (stderr.length < OUTPUT_CAP) stderr += chunk.toString("utf8"); });
    child.on("error", () => finish({ code: null, timedOut: false, failed: true }));
    child.on("close", (code) => finish({ code, timedOut: false, failed: false }));
  });
}

function parseHit(line: string): RecallHit | null {
  const fields = line.split("\t");
  if (fields.length < 5 || !/^[A-Za-z0-9-]{1,32}$/.test(fields[1]!)) return null;
  return { id: fields[1]!, title: fields.slice(2, -2).join(" "), evidence: fields[fields.length - 2]! };
}

// The first stderr line that is neither the trace nor a Node warning. A reason
// that repeats part of the query is replaced, so no query text reaches the
// block or the log through it.
export function failureReason(stderr: string, code: number | null, query: string): string {
  const fallback = `broker exited with code ${code ?? "none"}`;
  const line = stderr.split(/\r?\n/).map((l) => l.trim()).find((l) => l
    && !l.startsWith("semantic-trace") && !/^\(node:\d+\)|ExperimentalWarning|^\(Use `node --trace-warnings/.test(l));
  if (!line) return fallback;
  const reason = oneLine(line, 160);
  const needle = query.trim().slice(0, 32).trim();
  if (needle.length >= 8 && reason.toLowerCase().includes(needle.toLowerCase())) return fallback;
  return reason;
}

export function verdictOf(run: ChildRun, query: string, budgetMs: number): RecallResult {
  const trace = run.stderr.split(/\r?\n/).find((l) => l.startsWith("semantic-trace\t")) ?? null;
  if (run.timedOut) return unavailable(`timed out after ${Math.ceil(budgetMs / 1000)} s`, trace);
  if (run.failed) return unavailable("broker could not start", trace);
  const lines = run.stdout.split(/\r?\n/);
  const status = lines.find((l) => l.startsWith("status: "))?.slice(8).trim();
  const backend = backendLabel(/\tbackend=([^\t]+)/.exec(trace ?? "")?.[1] ?? "twg");
  const hits = lines.filter((l) => l.startsWith("hit\t")).map(parseHit).filter((hit): hit is RecallHit => hit !== null);
  if (run.code === 0 && status === "hit" && hits.length) return { outcome: "hits", backend, hits, dropped: 0, trace };
  if (run.code === 1 && status === "no match") return { outcome: "empty", backend, trace };
  return unavailable(failureReason(run.stderr, run.code, query), trace);
}

export async function runRecall(o: SearchOptions): Promise<RecallResult> {
  const platform = o.platform ?? process.platform;
  const broker = brokerPath(o.workspace);
  if (!fs.existsSync(broker)) return unavailable("broker not installed");
  const space = spaceKeyFrom(o.configPath);
  if (space.startsWith("<")) return unavailable("no space key configured");
  if (o.budgetMs < MIN_SEARCH_MS) return unavailable("no time left before the hook deadline");
  const run = await runChild([broker, "search", "--space", space, "--query", o.query, "--limit", "5"], o, platform);
  return verdictOf(run, o.query, o.budgetMs);
}
