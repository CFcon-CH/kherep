import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const WORKER_TIMING_ENV = "KHEREP_CODEX_TEST_TIMING";
const TEST_FILE = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.test\.mts$/;
const RECORD_FILE = /^([1-9]\d{0,9})\.([a-f0-9]{32})\.(start|exit)\.json$/;
const ACTIVE_LIMIT = 8;

interface Start {
  file: string;
  pid: number;
  ppid: number;
  started: number;
  nonce: string;
}

interface Exit extends Start {
  wallMs: number;
  cpuMs: number;
  code: number;
}

interface WorkerTiming {
  directory: string;
  args: string[];
  environment: Record<string, string>;
  report(parentPid: number | undefined, heartbeat: boolean): void;
  close(): void;
}

export function workerTimingEnabled(target: string, host: string, githubActions: string | undefined): boolean {
  return target === "win32" && host === "win32" && githubActions === "true";
}

const nonnegativeInt = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

function readRecord(file: string, pid: number, nonce: string, parent: number, files: Set<string>): Start | Exit | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && value.pid === pid && value.nonce === nonce && value.ppid === parent
      && nonnegativeInt(value.started) && files.has(value.file) ? value as Start | Exit : null;
  } catch { return null; }
}

export function prepareWorkerTiming(repo: string, selection: string[], emit: (line: string) => void = console.error): WorkerTiming {
  const files = new Set(selection.filter(file => TEST_FILE.test(file)));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-codex-worker-"));
  const close = (): void => {
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* Timing does not decide the test verdict. */ }
  };
  try {
    fs.writeFileSync(path.join(directory, "selection.json"), JSON.stringify({ repo, files: [...files] }), { flag: "wx", mode: 0o600 });
  } catch (error) {
    close();
    throw error;
  }
  const starts = new Map<string, Start>();
  const exited = new Set<string>();
  const nonces = new Set<string>();
  const consumed = new Set<string>();
  let readFailed = false;
  const report = (parentPid: number | undefined, heartbeat: boolean): void => {
    if (!parentPid) return;
    let names: string[];
    try { names = fs.readdirSync(directory); } catch {
      if (!readFailed) emit("codex-worker-timing: worker records unavailable");
      readFailed = true;
      return;
    }
    // Consume starts first even when both markers appeared between polls.
    for (const phase of ["start", "exit"] as const) for (const name of names) {
      const marker = RECORD_FILE.exec(name);
      if (!marker || marker[3] !== phase || consumed.has(name)) continue;
      const value = readRecord(path.join(directory, name), Number(marker[1]), marker[2], parentPid, files);
      if (!value || exited.has(value.file)) continue;
      const identity = "file=" + value.file + " pid=" + value.pid + " ppid=" + value.ppid;
      if (phase === "start") {
        if (starts.has(value.file) || nonces.has(value.nonce)) continue;
        starts.set(value.file, value);
        nonces.add(value.nonce);
        consumed.add(name);
        emit("codex-worker-timing: start " + identity);
      } else {
        const start = starts.get(value.file);
        if (!start || start.pid !== value.pid || start.nonce !== value.nonce || start.started !== value.started
          || !("wallMs" in value) || !nonnegativeInt(value.wallMs) || !nonnegativeInt(value.cpuMs) || !nonnegativeInt(value.code)) continue;
        exited.add(value.file);
        consumed.add(name);
        emit("codex-worker-timing: exit " + identity + " wall-ms=" + value.wallMs + " cpu-ms=" + value.cpuMs + " code=" + value.code);
      }
    }
    if (heartbeat) {
      const active = [...starts.values()].filter(value => !exited.has(value.file)).sort((a, b) => a.started - b.started);
      const now = Date.now();
      const details = active.slice(0, ACTIVE_LIMIT).map(value => value.file + "@" + value.pid + ":" + Math.max(0, now - value.started) + "ms");
      emit("codex-worker-timing: selected=" + files.size + " started=" + starts.size + " exited=" + exited.size
        + " active=" + active.length + " omitted=" + Math.max(0, active.length - ACTIVE_LIMIT) + (details.length ? " " + details.join(" ") : ""));
    }
  };
  return { directory, args: ["--import", import.meta.url], environment: { [WORKER_TIMING_ENV]: directory }, report, close };
}

// The preload examines only this Node worker's entry. The test-runner parent
// and nested test subprocesses cannot become records for a different PID.
function recordWorker(): void {
  const directory = process.env[WORKER_TIMING_ENV];
  const entry = process.argv[1];
  if (!directory || !path.isAbsolute(directory) || !entry || !process.env.NODE_TEST_CONTEXT) return;
  try {
    const selectionPath = path.join(directory, "selection.json");
    const stat = fs.lstatSync(selectionPath);
    if (!stat.isFile() || stat.size > 128_000) return;
    const { repo, files } = JSON.parse(fs.readFileSync(selectionPath, "utf8"));
    if (typeof repo !== "string" || !path.isAbsolute(repo) || !Array.isArray(files)) return;
    const file = path.relative(repo, path.resolve(entry)).split(path.sep).join("/");
    if (!TEST_FILE.test(file) || !files.includes(file)) return;

    const started = Date.now();
    const monotonicStart = performance.now();
    // Windows can assign a PID again before the observer's next poll.
    const nonce = randomBytes(16).toString("hex");
    const identity: Start = { file, pid: process.pid, ppid: process.ppid, started, nonce };
    const save = (phase: "start" | "exit", value: Start | Exit): void => {
      const marker = path.join(directory, identity.pid + "." + nonce + "." + phase + ".json");
      fs.writeFileSync(marker + ".tmp", JSON.stringify(value), { flag: "wx", mode: 0o600 });
      fs.renameSync(marker + ".tmp", marker);
    };
    save("start", identity);
    process.once("exit", code => {
      try {
        const { user, system } = process.cpuUsage();
        save("exit", { ...identity, code, wallMs: Math.round(performance.now() - monotonicStart),
          cpuMs: Math.round((user + system) / 1000) });
      } catch { /* A missing timing record is visible in the parent summary. */ }
    });
  } catch { /* No raw path or error enters either test stream. */ }
}

recordWorker();
