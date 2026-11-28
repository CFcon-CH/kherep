import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";

import type { LunaStore } from "./confluence-luna-auth.mts";
import { LunaError } from "./confluence-luna-http.mts";

const MAX_BYTES = 96 * 1024;
const storageError = () => new LunaError("Luna authorization: protected Windows storage is unavailable");
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

function runPowerShell(script: string, bytes: Buffer, reason: () => LunaError): Promise<string> {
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

export async function openLunaBrowser(url: string): Promise<void> {
  const target = new URL(url);
  const error = () => new LunaError("Luna authorization: could not open the Windows browser");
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

// The OS account, independent of Codex home overrides, selects the credential
// directory. The optional directory exists for synthetic Windows tests only.
export function windowsLunaStore(testDirectory?: string): LunaStore {
  return {
    async transaction(action, signal) {
      if (process.platform !== "win32") throw new LunaError("Luna authorization: Windows protected storage is required");
      signal?.throwIfAborted();
      let file: string;
      let lock: string;
      let handle: Awaited<ReturnType<typeof open>>;
      try {
        const directory = testDirectory ?? path.join(userInfo().homedir, ".kherep", "semantic-luna");
        if (!path.isAbsolute(directory)) throw storageError();
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const canonical = await realpath(directory);
        if (path.normalize(directory).toLowerCase() !== canonical.toLowerCase()) throw storageError();
        file = path.join(canonical, "connection.dpapi");
        lock = path.join(canonical, "connection.lock");
        handle = await open(lock, "wx", 0o600);
      } catch (error) {
        if (errno(error) === "EEXIST") throw new LunaError("Luna authorization: protected storage is busy");
        throw storageError();
      }
      try {
        signal?.throwIfAborted();
        return await action({ load: () => load(file), save: (value) => save(file, value) });
      } finally {
        try {
          await handle.close();
          await unlink(lock);
        } catch {
          throw storageError();
        }
      }
    },
  };
}
