import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { fullyQualifiedPath } from "../../../claude/hooks/lib/trusted-executable.mts";
import { captureRuntimeSourceIdentity } from "./daemon-source.mts";
import { MacServiceAdapter } from "./service-platform-mac.mts";
import { runMacCommand, type MacCommand } from "./service-platform-mac-native.mts";
import { WindowsServiceAdapter } from "./service-platform-windows.mts";
import { supportedServicePlatform } from "./service-platform.mts";
import type { ServiceBinding, ServiceRunnerIdentity, ServiceSelection } from "./service-types.mts";
import type { NativeInvokeDeps } from "./service-windows-invoke.mts";

type AssertedBinding = ServiceSelection & { configDir: string; workspace: string };
type ReadRunnerBinding = (selection: ServiceSelection) => Promise<ServiceBinding | null>;

const macTools = new Map([["launchctl", "/bin/launchctl"], ["plutil", "/usr/bin/plutil"], ["ps", "/bin/ps"],
  ["/bin/ls", "/bin/ls"], ["/usr/bin/osascript", "/usr/bin/osascript"]]);
const macRunnerCommand: MacCommand = (file, ...args) => {
  const executable = macTools.get(file);
  if (!executable) throw new Error("LaunchAgent runner probe is unsupported");
  return runMacCommand(executable, ...args);
};

function windowsRunnerRead(): NativeInvokeDeps {
  const root = process.env.SystemRoot;
  if (!root || !/^[A-Za-z]:[\\/]/u.test(root)) throw new Error("Windows system root is unavailable");
  const system32 = path.win32.join(root, "System32");
  const shell = path.win32.join(system32, "WindowsPowerShell", "v1.0");
  return { spawn: (_command, args, options) => spawnSync(path.win32.join(shell, "powershell.exe"), args, { ...options, env: {
    SystemRoot: root, WINDIR: root, PATH: system32, PSModulePath: path.win32.join(shell, "Modules"),
    TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: os.userInfo().homedir,
    KHEREP_SERVICE_PAYLOAD: options.env?.KHEREP_SERVICE_PAYLOAD,
  } }) };
}

async function readInstalledRunner(selection: ServiceSelection): Promise<ServiceBinding | null> {
  const platform = supportedServicePlatform();
  const runtime: ServiceRunnerIdentity = { pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString(),
    nodeExecutable: process.execPath, source: captureRuntimeSourceIdentity() };
  if (!runtime.source.verified || Object.keys(process.env).some(key => /^(?:NODE_OPTIONS|NODE_PATH)$/iu.test(key))) return null;
  if (platform === "win32") return new WindowsServiceAdapter(undefined, windowsRunnerRead()).readOwnedRunner(selection, runtime);
  const { homedir, uid, gid } = os.userInfo();
  return new MacServiceAdapter(runtime.source.root, homedir, uid, gid, macRunnerCommand).readOwnedRunner(selection, runtime);
}

export async function resolveServiceRunnerBinding(asserted: AssertedBinding, read: ReadRunnerBinding = readInstalledRunner): Promise<ServiceBinding> {
  const { configDir, workspace, ...selection } = asserted;
  let binding: ServiceBinding | null;
  try { binding = await read(selection); }
  catch { throw new Error("installed service runner authority unavailable"); }
  if (!binding) throw new Error("installed service runner authority unavailable");
  const windows = binding.platform === "win32";
  const normal = (value: string) => windows ? path.win32.resolve(value).toLowerCase() : path.posix.resolve(value);
  const qualified = (value: string) => !value.includes("\0") && fullyQualifiedPath(value, binding.platform);
  const matches = (claim: string, actual: string) => qualified(claim) && qualified(actual) && normal(claim) === normal(actual);
  if (selection.serviceName !== binding.serviceName || selection.taskPath !== binding.taskPath
    || !matches(configDir, binding.configRoot) || !matches(workspace, binding.workspace)) {
    throw new Error("installed service runner binding differs from arguments");
  }
  return binding;
}
