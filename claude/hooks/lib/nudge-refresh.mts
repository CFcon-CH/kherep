import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";

import { checkoutFor } from "./orchestra-checkout.mts";
import { isKherepScope, joinPathLike, productEnv, type ScopePayload } from "./workspace-scope.mts";

// A bare "bash" can resolve to the WSL stub on Windows. The scripts expect
// Git Bash, which understands the Windows paths passed to them.
const GIT_BASH_CANDIDATES = [
  "C:/Program Files/Git/bin/bash.exe",
  "C:/Program Files (x86)/Git/bin/bash.exe",
];

function resolveBash(): string {
  const configured = productEnv(process.env, "BASH");
  if (configured) return configured;
  if (process.platform !== "win32") return "bash";
  const local = process.env.LOCALAPPDATA
    ? [process.env.LOCALAPPDATA.replace(/\\/g, "/") + "/Programs/Git/bin/bash.exe"]
    : [];
  for (const candidate of [...GIT_BASH_CANDIDATES, ...local]) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return "bash";
}

// Confirm the detached process started and leave it to write its own report.
export async function startNudgeRefresh(payload: ScopePayload | null, scriptRelative: string): Promise<number | null> {
  const root = checkoutFor(payload, process.env.CLAUDE_HOME || path.join(os.homedir(), ".claude"));
  if (!root) return null;
  const script = joinPathLike(root, scriptRelative);
  if (!fs.existsSync(script)) return null;

  try {
    const child = spawn(resolveBash(), [script], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    await once(child, "spawn");
    child.unref();
    const pid = child.pid;
    return pid !== undefined && Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

type NudgeReport =
  | { kind: "missing"; payload: ScopePayload | null }
  | { kind: "report"; payload: ScopePayload | null; file: string; ageHours: number; report: string };

export function readNudgeReport(bytes: Buffer, reportPath: () => string): NudgeReport | null {
  let payload: ScopePayload | null;
  try {
    payload = JSON.parse(bytes.toString("utf8") || "{}") as ScopePayload | null;
  } catch {
    return null;
  }
  if (!isKherepScope(payload)) return null;

  const file = reportPath();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return { kind: "missing", payload };
  }

  const ageHours = (Date.now() - stat.mtimeMs) / 3_600_000;
  try {
    return { kind: "report", payload, file, ageHours, report: fs.readFileSync(file, "utf8") };
  } catch {
    return null;
  }
}
