import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { codexGrantPresence, type CodexGrantStore } from "./confluence-codex-auth.mts";
import { CodexTransportError } from "./confluence-codex-http.mts";

const MAX_BYTES = 96 * 1024;
const grantName = "connection.dpapi";
// Keep the on-disk directory name so existing DPAPI grants and lock markers still resolve.
const grantDirectory = (home: string) => path.join(home, ".kherep", "semantic-luna");
const samePath = (left: string, right: string) => path.normalize(left).toLowerCase() === right.toLowerCase();
const storageError = () => new CodexTransportError("Codex authorization: protected Windows storage is unavailable");
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

// Atomic replacement lets the installer read a protected snapshot without locking or making changes.
export async function windowsCodexGrantPresence(home?: string): Promise<"present" | "missing" | "unknown"> {
  try {
    const directory = grantDirectory(home ?? userInfo().homedir);
    if (!path.isAbsolute(directory)) return "unknown";
    const canonical = realpathSync(directory);
    if (!samePath(directory, canonical)) return "missing";
    const file = path.join(canonical, grantName);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BYTES) return "missing";
    return codexGrantPresence(await load(file));
  } catch (error) {
    return errno(error) === "ENOENT" || errno(error) === "ENOTDIR" ? "missing" : "unknown";
  }
}

function runPowerShell(script: string, bytes: Buffer, reason: () => CodexTransportError): Promise<string> {
  const systemRoot = process.env.SystemRoot;
  if (process.platform !== "win32" || !systemRoot || !path.isAbsolute(systemRoot)) throw reason();
  const exe = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const encoded = Buffer.from("$ErrorActionPreference = 'Stop'; " + script, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: 10_000,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot },
    });
    let output = "", exceeded = false;
    child.stdout.setEncoding("ascii").on("data", (part: string) => {
      if (output.length + part.length > MAX_BYTES * 2) {
        exceeded = true;
        child.kill();
      } else if (!exceeded) output += part;
    });
    child.on("error", () => reject(reason()));
    child.stdin.on("error", () => reject(reason()));
    child.on("close", (code) => code === 0 && !exceeded ? resolve(output) : reject(reason()));
    child.stdin.end(bytes.toString("base64"));
  });
}

async function protect(bytes: Buffer, operation: "Protect" | "Unprotect"): Promise<Buffer> {
  const output = await runPowerShell(
    "Add-Type -AssemblyName System.Security; " +
    "$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
    `$result = [Security.Cryptography.ProtectedData]::${operation}($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    "[Console]::Out.Write([Convert]::ToBase64String($result));", bytes, storageError,
  );
  if (!/^[A-Za-z0-9+/]+=*$/.test(output)) throw storageError();
  const result = Buffer.from(output, "base64");
  if (!result.length || result.length > MAX_BYTES) throw storageError();
  return result;
}

export async function openWindowsCodexBrowser(url: string): Promise<void> {
  const target = new URL(url);
  const error = () => new CodexTransportError("Codex authorization: could not open the Windows browser");
  if (target.origin !== "https://auth.openai.com" || target.pathname !== "/api/accounts/authorize" ||
    target.username || target.password || target.hash || target.searchParams.has("id_token_hint")) throw error();
  await runPowerShell(
    "$url = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); " +
    "$start = [Diagnostics.ProcessStartInfo]::new(); $start.FileName = $url; $start.UseShellExecute = $true; " +
    "[void][Diagnostics.Process]::Start($start);", Buffer.from(url), error,
  );
}

async function load(file: string) {
  const handle = await open(file, "r").catch((error) => {
    if (errno(error) === "ENOENT") return undefined;
    throw storageError();
  });
  if (!handle) return undefined;
  let encrypted: Buffer;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) throw storageError();
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw storageError();
    encrypted = bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  try {
    return JSON.parse((await protect(encrypted, "Unprotect")).toString("utf8"));
  } catch {
    throw storageError();
  }
}

async function save(file: string, value: unknown) {
  const data = Buffer.from(JSON.stringify(value));
  if (data.length > MAX_BYTES - 1024) throw storageError();
  const bytes = await protect(data, "Protect");
  const candidate = `${file}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const handle = await open(candidate, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(candidate, file);
    created = false;
  } catch {
    throw storageError();
  } finally {
    if (created) await unlink(candidate).catch(() => {});
  }
}

// libuv uses this Win32 flag to open without sharing. Node does not export it.
const EXLOCK = 0x10000000;
const LOCK_WAIT_MS = 2_000;
const isMarker = (stat: BigIntStats) => stat.isFile() && stat.size === 0n && stat.nlink === 1n;
const sameMarker = (left: BigIntStats, right: BigIntStats) => left.dev === right.dev && left.ino === right.ino;

async function verifyHeldMarker(file: string, handle: FileHandle, before?: BigIntStats): Promise<void> {
  const [owned, named] = await Promise.all([handle.stat({ bigint: true }), lstat(file, { bigint: true })]);
  if (!isMarker(owned) || !isMarker(named) || !sameMarker(owned, named) || (before && !sameMarker(owned, before)))
    throw storageError();
  const second = await open(file, "r").catch(error => {
    if (errno(error) === "EBUSY") return undefined;
    throw storageError();
  });
  if (second) {
    await second.close();
    throw storageError();
  }
}

async function lockMarker(file: string, signal?: AbortSignal): Promise<FileHandle> {
  const deadline = performance.now() + LOCK_WAIT_MS;
  while (true) {
    signal?.throwIfAborted();
    try {
      const before = await lstat(file, { bigint: true }).catch(error => {
        if (errno(error) === "ENOENT") return undefined;
        throw error;
      });
      if (before && !isMarker(before)) throw storageError();
      const handle = await open(file, constants.O_CREAT | constants.O_RDWR | EXLOCK, 0o600);
      try {
        await verifyHeldMarker(file, handle, before);
        return handle;
      } catch {
        await handle.close();
        throw storageError();
      }
    } catch (error) {
      if (errno(error) !== "EBUSY") throw storageError();
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new CodexTransportError("Codex authorization: protected storage is busy");
      await wait(Math.min(50, remaining), undefined, { signal });
    }
  }
}

// The OS account, independent of Codex home overrides, selects the credential
// directory. The optional overrides exist for synthetic Windows tests only.
export function windowsCodexStore(
  testDirectory?: string,
  closeLock = (handle: FileHandle) => handle.close(),
): CodexGrantStore {
  return {
    async transaction(action, signal) {
      if (process.platform !== "win32") throw new CodexTransportError("Codex authorization: Windows protected storage is required");
      signal?.throwIfAborted();
      let canonical: string;
      try {
        const directory = testDirectory ?? grantDirectory(userInfo().homedir);
        if (!path.isAbsolute(directory)) throw storageError();
        await mkdir(directory, { recursive: true, mode: 0o700 });
        canonical = await realpath(directory);
        if (!samePath(directory, canonical)) throw storageError();
      } catch (error) {
        throw storageError();
      }
      const file = path.join(canonical, grantName);
      const handle = await lockMarker(path.join(canonical, "connection.lock"), signal);
      let result;
      let closeFailed = false;
      try {
        signal?.throwIfAborted();
        result = await action({ load: () => load(file), save: (value) => save(file, value) });
      } finally {
        try {
          await closeLock(handle);
        } catch {
          closeFailed = true;
        }
      }
      if (closeFailed) throw storageError();
      return result;
    },
  };
}
