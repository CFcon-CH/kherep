import childProcess from "node:child_process";
import os from "node:os";
import path from "node:path";
import { codexCommand } from "../../modules/control-plane/node/codex-binary.mts";
import { fullyQualifiedPath, requireTrustedExecutable, type ExecutableLookup } from "../../claude/hooks/lib/trusted-executable.mts";

const EXECUTABLE = "KHEREP_CODEX_EXECUTABLE";
const OPERAND = "KHEREP_CODEX_OPERAND";
const CMD_UNSAFE = /[\u0000-\u001f\u007f-\u009f"%!^&|<>*?]/u;

interface CodexInvocation {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: true;
}

function localDrivePath(value: string | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z]:[\\/]/u.test(value)
    && !CMD_UNSAFE.test(value.slice(2)) && !value.slice(2).includes(":")
    && !value.split(/[\\/]/u).some(part => part === "." || part === "..");
}

function packagedCommand(args: string[]): { source: string; operand?: string } {
  if (Array.isArray(args) && args.every(value => typeof value === "string")) {
    if (args.length === 1 && args[0] === "--version") {
      return { source: '""%KHEREP_CODEX_EXECUTABLE%" --version"' };
    }
    if (args.length === 4 && args[0] === "plugin" && args[1] === "marketplace" && args[2] === "list" && args[3] === "--json") {
      return { source: '""%KHEREP_CODEX_EXECUTABLE%" plugin marketplace list --json"' };
    }
    if (args.length === 5 && args[0] === "plugin" && args[1] === "marketplace" && args[4] === "--json") {
      const operand = args[3];
      if (args[2] === "remove" && operand === "kherep") {
        return { source: '""%KHEREP_CODEX_EXECUTABLE%" plugin marketplace remove "%KHEREP_CODEX_OPERAND%" --json"', operand };
      }
      if (args[2] === "add" && operand.startsWith("./")) {
        const name = operand.slice(2);
        if (name && !/[\\/:]/u.test(name) && !/[ .]$/u.test(name) && !CMD_UNSAFE.test(name)) {
          return { source: '""%KHEREP_CODEX_EXECUTABLE%" plugin marketplace add "%KHEREP_CODEX_OPERAND%" --json"', operand };
        }
      }
    }
    if (args.length === 3 && args[0] === "plugin" && args[1] === "add" && args[2] === "kherep-maestro@kherep") {
      return { source: '""%KHEREP_CODEX_EXECUTABLE%" plugin add "%KHEREP_CODEX_OPERAND%""', operand: args[2] };
    }
  }
  throw new Error("Unsupported packaged Codex command or operand");
}

export function resolveCodexCommand(options: ExecutableLookup = {}) {
  return requireTrustedExecutable("codex", { ...options, preferNative: true });
}

export function codexInvocation(command: string, args: string[], platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env, launcherExists?: (file: string) => boolean): CodexInvocation {
  if (platform !== "win32") return { command, args };
  if (typeof command !== "string" || !fullyQualifiedPath(command, platform)) {
    throw new Error("Codex executable must have an absolute path");
  }
  const extension = path.win32.extname(command).toLowerCase();
  if (extension === ".cmd") {
    const launch = codexCommand(command, args, platform, launcherExists);
    return { command: launch.file, args: launch.args };
  }
  if (extension !== ".exe" && extension !== ".com") throw new Error("Unsupported Codex executable type on Windows");
  if (!/[\\/]WindowsApps[\\/]/iu.test(command)) return { command, args };
  if (extension !== ".exe" || !localDrivePath(command)) throw new Error("Unsupported packaged Codex executable path");

  // SystemRoot is the OS-supplied Windows directory. Do not resolve cmd from
  // PATH, ComSpec, or WINDIR. /s removes the outer quotes around the fixed
  // program and leaves the quoted references intact. /v:off disables delayed
  // expansion, and only validated values enter the dedicated environment slots.
  const systemRoot = environment.SystemRoot;
  if (!localDrivePath(systemRoot)) throw new Error("Codex requires a local absolute SystemRoot on Windows");
  const { source, operand } = packagedCommand(args);
  const env = Object.fromEntries(Object.entries(environment).filter(([name]) => {
    const key = name.toUpperCase();
    return key !== EXECUTABLE && key !== OPERAND;
  }));
  env[EXECUTABLE] = command;
  if (operand !== undefined) env[OPERAND] = operand;
  return {
    command: path.win32.join(systemRoot, "System32", "cmd.exe"),
    args: ["/d", "/v:off", "/s", "/c", source],
    env,
    windowsVerbatimArguments: true,
  };
}

export function codexEnvironment(
  codexHome?: string,
  platform: string = process.platform,
  environment = process.env,
  home = os.homedir(),
) {
  const requestedHome = codexHome || environment.CODEX_HOME;
  const platformPath = platform === "win32" ? path.win32 : path;
  if (platform === "win32" && requestedHome &&
      platformPath.resolve(requestedHome) === platformPath.resolve(home, ".codex")) {
    const cleaned = { ...environment };
    delete cleaned.CODEX_HOME;
    return cleaned;
  }
  return codexHome ? { ...environment, CODEX_HOME: codexHome } : environment;
}

// A command whose stdout is a document to parse (--json) asks for stdout only:
// Codex prints warnings to stderr, for example when CODEX_HOME lies under a
// temporary directory, and appending them breaks JSON.parse (#55).
export function codexOutput(stdout: string | null | undefined, stderr: string | null | undefined, stdoutOnly = false) {
  return (stdoutOnly ? stdout || "" : `${stdout || ""}\n${stderr || ""}`).trim();
}

export function runCodex(args: string[], options: { cwd?: string; codexHome?: string; stdoutOnly?: boolean } = {}) {
  const command = resolveCodexCommand({ cwd: options.cwd });
  const environment = codexEnvironment(options.codexHome);
  const invocation = codexInvocation(command, args, process.platform, environment);
  const result = childProcess.spawnSync(invocation.command, invocation.args, {
    cwd: options.cwd,
    encoding: "utf8",
    env: invocation.env ?? environment,
    shell: false,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    stdio: [process.platform === "win32" ? "inherit" : "ignore", "pipe", "pipe"],
    windowsHide: process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = result.stderr?.trim();
    throw new Error(`codex ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`);
  }
  return codexOutput(result.stdout, result.stderr, options.stdoutOnly);
}
