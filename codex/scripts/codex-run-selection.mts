import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";

import { errorMessage } from "../../bootstrap/shape.mts";
import { combineTapReports } from "./codex-run-tap.mts";
import { prepareWorkerTiming, WORKER_TIMING_ENV } from "./codex-run-worker-timing.mts";

const WINDOWS_ACL_FILES = [
  "codex/hooks/kb-recall-cache.test.mts",
  "codex/hooks/kb-recall-hooks.test.mts",
  "codex/hooks/kb-recall-cache-slot-semantics.test.mts",
];

interface RunSelection {
  tap: string;
  repo: string;
  patterns: string[];
  selectFiles: () => string[];
  withTiming: boolean;
  isolateWindowsAcl: boolean;
}
interface Phase {
  tap: string;
  args: string[];
  files: () => string[];
  serial?: boolean;
}

async function runPhase(phase: Phase, run: RunSelection, env: NodeJS.ProcessEnv): Promise<number> {
  fs.rmSync(phase.tap, { force: true });
  const args = ["--test", "--test-reporter=spec", "--test-reporter-destination=stdout",
    "--test-reporter=tap", "--test-reporter-destination=" + phase.tap];
  if (phase.serial) args.push("--test-concurrency=1");
  const options = { cwd: run.repo, stdio: "inherit" as const, env };
  let timing: ReturnType<typeof prepareWorkerTiming> | undefined;
  if (run.withTiming) {
    try { timing = prepareWorkerTiming(run.repo, phase.files()); }
    catch { console.error("codex-worker-timing: setup unavailable"); }
  }
  if (!timing) {
    const child = spawnSync(process.execPath, [...args, ...phase.args], options);
    if (child.error) throw child.error;
    return child.status ?? 1;
  }
  const workerTiming = timing;
  let timer: NodeJS.Timeout | undefined;
  let pid: number | undefined;
  try {
    const child = spawn(process.execPath, [...args, ...workerTiming.args, ...phase.args], {
      ...options, env: { ...env, ...workerTiming.environment },
    });
    pid = child.pid;
    timer = setInterval(() => workerTiming.report(pid, true), 30_000);
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return status ?? 1;
  } finally {
    clearInterval(timer);
    workerTiming.report(pid, true);
    workerTiming.close();
  }
}

function fail(reason: string): void {
  console.error("codex-run-guard: " + reason);
}

export async function runSelectedTests(run: RunSelection): Promise<number> {
  // An inherited NODE_TEST_CONTEXT=child-v8 suppresses the reporter output.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env[WORKER_TIMING_ENV];
  const ordinaryPhase = { tap: run.tap, args: run.patterns, files: run.selectFiles };
  if (!run.isolateWindowsAcl) return runPhase(ordinaryPhase, run, env);

  fs.rmSync(run.tap, { force: true });
  const selected = run.selectFiles();
  // Keep the ordinary empty-run report for the existing C1, C2 and C3 diagnostics.
  if (selected.length === 0) return runPhase(ordinaryPhase, run, env);
  const missing = WINDOWS_ACL_FILES.filter(file => !selected.includes(file));
  if (missing.length) {
    fail("Windows ACL tests missing from selection: " + missing.join(", "));
    return 2;
  }
  const rest = selected.filter(file => !WINDOWS_ACL_FILES.includes(file));
  if (rest.length === 0 || new Set(selected).size !== selected.length) {
    fail("Windows test selection must be nonduplicated and include remaining tests");
    return 2;
  }
  const phases = [
    { name: "isolated Windows ACL tests", tap: run.tap + ".acl.tap", args: WINDOWS_ACL_FILES, files: () => WINDOWS_ACL_FILES, serial: true },
    { name: "remaining Windows tests", tap: run.tap + ".rest.tap", args: rest, files: () => rest },
  ];
  let result = 0;
  const completed: { name: string; tap: string; status: number }[] = [];
  for (const phase of phases) {
    const status = await runPhase(phase, run, env);
    completed.push({ name: phase.name, tap: phase.tap, status });
    if (status !== 0) {
      fail(phase.name + " exited with status " + status);
      result ||= status;
    }
  }
  try {
    const reports = completed.map(({ name, tap, status }) => {
      try { return { name, status, text: fs.readFileSync(tap, "utf8") }; }
      catch (error) { throw new Error(name + " TAP unavailable: " + errorMessage(error)); }
    });
    fs.writeFileSync(run.tap, combineTapReports(reports), { flag: "wx" });
  } catch (error) {
    fail(errorMessage(error));
    return result || 2;
  }
  return result;
}
