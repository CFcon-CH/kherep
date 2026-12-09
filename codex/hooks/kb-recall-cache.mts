import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { TextDecoder } from "node:util";
const MAX_BYTES = 1024;
const TTL_MS = 600_000;
const WINDOWS_ACL_TIMEOUT_MS = 4_000;
const KEY = /^[a-f0-9]{64}$/;
const PAGE = /^[1-9][0-9]{0,29}$/;
export interface RankingHint {
  binding: string;
  ids: string[];
  truncated: boolean;
  createdAt: number;
}
interface Entry extends RankingHint { key: string }

// The same simple ACE and ancestor rules as the broker's private file checks.
// The cache directory is dedicated to these bounded receipts. The command
// examines ACLs only; it never receives a prompt, binding, or page ID.
const WINDOWS_CACHE_ACL = String.raw`
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$me = $identity.Value
$trusted = @($me, 'S-1-5-18', 'S-1-5-32-544')
$sections = ([Security.AccessControl.AccessControlSections]::Access -bor
  [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Group)
function CheckPath($target, $leaf) {
  $at = $target
  for ($depth = 0; $depth -lt 64; $depth++) {
    $attributes = [int][IO.File]::GetAttributes($at)
    $directory = ($attributes -band 16) -ne 0
    if (($attributes -band 1024) -ne 0 -or ($at -ne $target -and -not $directory)) { throw 'unsafe cache path' }
    $isRoot = $at -eq [IO.Path]::GetPathRoot($at)
    $private = $at -eq $leaf -or $at.StartsWith($leaf + '\', [StringComparison]::OrdinalIgnoreCase)
    $acl = if ($directory) {
      [IO.Directory]::GetAccessControl($at, $sections)
    } else {
      [IO.File]::GetAccessControl($at, $sections)
    }
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    $owners = $trusted
    if ($isRoot) { $owners += 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464' }
    if (($private -and $raw.Owner.Value -ne $me) -or (!$private -and $owners -notcontains $raw.Owner.Value)) { throw 'unsafe cache owner' }
    $control = [int]$raw.ControlFlags
    if (($control -band 4) -eq 0 -or $null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -gt 64 -or
      ($at -eq $leaf -and ($control -band 4096) -eq 0)) { throw 'unsafe cache ACL' }
    foreach ($ace in $raw.DiscretionaryAcl) {
      if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback -or ([int]$ace.AceType -notin 0,1) -or
        ([int]$ace.AceFlags -band 224) -ne 0) { throw 'unsafe cache ACE' }
      if ([int]$ace.AceType -ne 0 -or $trusted -contains $ace.SecurityIdentifier.Value) { continue }
      if ($private) { throw 'unsafe cache access' }
      if (([int]$ace.AceFlags -band 8) -ne 0) { continue }
      $read = 2685534377L
      if ($isRoot -and $ace.SecurityIdentifier.Value -eq 'S-1-5-11' -and ([int]$ace.AceFlags -band 31) -eq 0) { $read = $read -bor 4L }
      if (([int64]$ace.AccessMask -band (4294967295L -bxor $read)) -ne 0) { throw 'unsafe cache ancestor' }
    }
    if ($isRoot) { return }
    $at = [IO.Path]::GetDirectoryName($at)
  }
  throw 'unsafe cache depth'
}
try {
  # Keep one sentinel byte beyond a 3800-code-unit UTF-8 path and the frame overhead.
  # ConvertFrom-Json can outlast the whole ACL deadline on Windows PowerShell.
  $inputStream = [Console]::OpenStandardInput()
  $bytes = [byte[]]::new(11415)
  $length = 0
  while ($length -lt $bytes.Length) {
    $count = $inputStream.Read($bytes, $length, $bytes.Length - $length)
    if ($count -eq 0) { break }
    $length += $count
  }
  if ($length -eq $bytes.Length) { throw 'unsafe cache input' }
  $fields = [Text.UTF8Encoding]::new($false, $true).GetString($bytes, 0, $length).Split([char]10)
  if ($fields.Length -ne 3 -or $fields[1] -match '[\x00-\x1f]' -or
    $fields[2] -cnotmatch '\A[a-f0-9]{2}\.json\z') { throw 'unsafe cache input' }
  $create = [string]::Equals($fields[0], 'write', [StringComparison]::Ordinal)
  if (-not $create -and -not [string]::Equals($fields[0], 'read', [StringComparison]::Ordinal)) { throw 'unsafe cache input' }
  $leaf = $fields[1]
  if ($leaf -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFullPath($leaf) -ne $leaf -or
    $leaf.Substring(2).Contains(':') -or $leaf.Length -gt 3800 -or
    $leaf -notmatch '\\\.cache\\kherep-recall-rankings$') { throw 'unsafe cache target' }
  $parent = [IO.Path]::GetDirectoryName($leaf)
  if ($create -and -not [IO.Directory]::Exists($leaf)) {
    $baseDir = [IO.Path]::GetDirectoryName($parent)
    CheckPath $baseDir $leaf
    [void][IO.Directory]::CreateDirectory($parent)
    CheckPath $parent $leaf
    $rules = [Security.AccessControl.DirectorySecurity]::new()
    $rules.SetOwner($identity)
    $rules.SetAccessRuleProtection($true, $false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $rules.SetAccessRule($rule)
    [void][IO.Directory]::CreateDirectory($leaf, $rules)
  }
  CheckPath $leaf $leaf
  $file = [IO.Path]::Combine($leaf, $fields[2])
  # Enumerate the exact leaf name, including reparse entries which CheckPath rejects.
  $slotPresent = $false
  if ($create) {
    $slotEntries = [IO.Directory]::GetFileSystemEntries($leaf, $fields[2], [IO.SearchOption]::TopDirectoryOnly)
    if ($null -eq $slotEntries -or $slotEntries.Length -gt 1 -or
      ($slotEntries.Length -eq 1 -and -not [string]::Equals($slotEntries[0], $file, [StringComparison]::OrdinalIgnoreCase))) { throw 'unsafe cache path' }
    $slotPresent = $slotEntries.Length -eq 1
  }
  if (-not $create -or $slotPresent) { CheckPath $file $leaf }
  [Console]::Out.Write('ok')
} catch { exit 1 }
`;

const WINDOWS_SYSTEM = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0";
const WINDOWS_COMMAND = path.join(WINDOWS_SYSTEM, "powershell.exe");
const WINDOWS_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_CACHE_ACL];
const WINDOWS_OPTIONS = { windowsHide: true, env: { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows",
  PSModulePath: path.join(WINDOWS_SYSTEM, "Modules") } };

function windowsCacheInput(mode: "read" | "write", directory: string, file: string): string | undefined {
  if (directory.length > 3800 || !directory.isWellFormed() || /[\x00-\x1f]/u.test(directory)) return undefined;
  return [mode, directory, file].join("\n");
}

function checkWindows(directory: string, file: string, remainingMs?: () => number): void {
  const timeout = Math.min(WINDOWS_ACL_TIMEOUT_MS, remainingMs?.() ?? WINDOWS_ACL_TIMEOUT_MS);
  if (timeout <= 0) throw new Error("cache deadline expired");
  const input = windowsCacheInput("read", directory, file);
  if (input === undefined) throw new Error("unsafe cache path");
  const result = spawnSync(WINDOWS_COMMAND, WINDOWS_ARGS, { ...WINDOWS_OPTIONS,
    input, encoding: "utf8", timeout, maxBuffer: 4096 });
  if (result.status !== 0 || result.signal || result.error || result.stderr || result.stdout !== "ok") throw new Error("unsafe cache path");
  if (remainingMs?.() === 0) throw new Error("cache deadline expired");
}

// Once a recall result is ready, a slow ACL process must not hold the hook open.
const SAVE_MARGIN_MS = 250;
function checkWindowsWrite(directory: string, file: string, remainingMs?: () => number): Promise<boolean> {
  const timeout = Math.min(WINDOWS_ACL_TIMEOUT_MS, (remainingMs?.() ?? Infinity) - SAVE_MARGIN_MS);
  const input = windowsCacheInput("write", directory, file);
  if (timeout <= 0 || input === undefined) return Promise.resolve(false);
  const deadline = performance.now() + timeout;
  return new Promise(resolve => {
    const child = spawn(WINDOWS_COMMAND, WINDOWS_ARGS, WINDOWS_OPTIONS);
    let settled = false;
    let output = "";
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok) {
        try { child.kill("SIGKILL"); } catch { /* A child may already have closed. */ }
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), Math.max(0, Math.floor(deadline - performance.now())));
    child.on("error", () => finish(false));
    child.stdin.on("error", () => finish(false));
    child.stderr.on("data", () => finish(false));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (output.length + chunk.length > 2) finish(false);
      else output += chunk;
    });
    child.once("close", (code, signal) => finish(code === 0 && !signal && output === "ok" && performance.now() < deadline));
    child.stdin.end(input);
  });
}

// Windows releases the pipe on owner exit, even if publication is interrupted.
function lockWindowsSlot(directory: fs.BigIntStats, name: string, timeout: number): Promise<Server | undefined> {
  if (directory.ino === 0n || timeout <= 0) return Promise.resolve(undefined);
  const id = createHash("sha256").update([directory.dev, directory.ino, name].join(":")).digest("hex");
  return new Promise(resolve => {
    const server = createServer();
    server.maxConnections = 0;
    server.once("error", () => resolve(undefined));
    server.once("close", () => resolve(undefined));
    server.listen({ path: "\\\\.\\pipe\\kherep-rank-" + id, exclusive: true,
      signal: AbortSignal.timeout(timeout) }, () => resolve(server));
  });
}
function sameDirectory(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.isDirectory() && b.isDirectory() && a.ino === b.ino && a.dev === b.dev;
}

function checkPosix(directory: string, privateLeaf: boolean): void {
  const uid = process.getuid?.();
  let current = directory;
  for (let depth = 0; depth < 64; depth++) {
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || ![0, uid].includes(stat.uid)
      || ((stat.mode & 0o022) && !(stat.uid === 0 && stat.mode & 0o1000))
      || (current === directory && privateLeaf && (stat.uid !== uid || stat.mode & 0o077))) throw new Error("unsafe cache path");
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
  throw new Error("unsafe cache depth");
}

function sameFile(a: fs.Stats, b: fs.Stats): boolean {
  return b.isFile() && b.nlink === 1 && a.ino === b.ino && a.dev === b.dev && a.size === b.size
    && a.mode === b.mode && a.uid === b.uid && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
}

function readEntry(file: string, before: fs.Stats): Entry {
  if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > MAX_BYTES
    || (process.platform !== "win32" && (before.uid !== process.getuid?.() || before.mode & 0o077))) throw new Error("unsafe cache file");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameFile(before, fs.fstatSync(fd))) throw new Error("cache changed");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes !== before.size || !sameFile(before, fs.fstatSync(fd)) || !sameFile(before, fs.lstatSync(file))) throw new Error("cache changed");
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytes));
    const entry = JSON.parse(raw) as Entry;
    if (JSON.stringify(entry) !== raw || Object.keys(entry).length !== 5) throw new Error("invalid cache entry");
    return entry;
  } finally {
    fs.closeSync(fd);
  }
}

function valid(entry: Entry, key: string, now: number): boolean {
  return entry.key === key && typeof entry.binding === "string" && KEY.test(entry.binding)
    && typeof entry.truncated === "boolean" && Number.isSafeInteger(entry.createdAt)
    && entry.createdAt <= now && now - entry.createdAt < TTL_MS
    && Array.isArray(entry.ids) && entry.ids.length > 0 && entry.ids.length <= 5
    && new Set(entry.ids).size === entry.ids.length && entry.ids.every(id => typeof id === "string" && PAGE.test(id));
}

export function rankingCache(home: string, scope: readonly string[], remainingMs?: () => number) {
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  const directory = path.join(home, ".cache", "kherep-recall-rankings");
  // At most 256 slots. Colliding keys miss, and no stale index grows on disk.
  const name = key.slice(0, 2) + ".json";
  const file = path.join(directory, name);
  return {
    read(now = Date.now()): RankingHint | undefined {
      try {
        const before = fs.lstatSync(file);
        if (process.platform === "win32") checkWindows(directory, name, remainingMs);
        else checkPosix(directory, true);
        const entry = readEntry(file, before);
        if (!valid(entry, key, now)) return;
        const { binding, ids, truncated, createdAt } = entry;
        return { binding, ids, truncated, createdAt };
      } catch {
        // The ordinary authenticated broker route remains available.
      }
    },
    async write(hint: RankingHint, now = Date.now()): Promise<void> {
      // An inherited override can make Node abort on Windows pipe bind (nodejs/node#65057).
      if (process.platform === "win32" && Object.hasOwn(process.env, "NODE_PENDING_PIPE_INSTANCES")) return;
      const entry: Entry = { key, ...hint };
      if (!valid(entry, key, now)) return;
      const temporary = file + "." + randomUUID();
      let created = false;
      let lock: Server | undefined;
      try {
        if (process.platform === "win32") {
          const before = fs.lstatSync(file, { throwIfNoEntry: false });
          const directoryBefore = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
          if (!await checkWindowsWrite(directory, name, remainingMs)) return;
          const directoryAfter = fs.lstatSync(directory, { bigint: true });
          if (!directoryAfter.isDirectory() || (directoryBefore && !sameDirectory(directoryBefore, directoryAfter))) return;
          const lockBudget = Math.min(SAVE_MARGIN_MS, (remainingMs?.() ?? Infinity) - SAVE_MARGIN_MS);
          lock = await lockWindowsSlot(directoryAfter, name, lockBudget);
          if (!lock?.listening || (remainingMs?.() ?? Infinity) <= SAVE_MARGIN_MS
            || !sameDirectory(directoryAfter, fs.lstatSync(directory, { bigint: true }))) return;
          // Another completion may have started or published while the ACL was checked.
          const after = fs.lstatSync(file, { throwIfNoEntry: false });
          if (before ? !after || !sameFile(before, after) : after) return;
          if (after) {
            try {
              const current = readEntry(file, after);
              if (current.createdAt > entry.createdAt && valid(current, key, current.createdAt)) return;
            } catch { /* The authenticated writer can replace a corrupt cache record. */ }
          }
        } else {
          checkPosix(home, false);
          fs.mkdirSync(path.dirname(directory), { mode: 0o700, recursive: true });
          checkPosix(path.dirname(directory), false);
          fs.mkdirSync(directory, { mode: 0o700, recursive: true });
          checkPosix(directory, true);
        }
        const fd = fs.openSync(temporary, "wx", 0o600);
        created = true;
        try {
          fs.writeFileSync(fd, JSON.stringify(entry));
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(temporary, file);
      } catch {
        if (created) {
          try { fs.unlinkSync(temporary); } catch { /* A later read still requires a valid finalized slot. */ }
        }
      } finally {
        lock?.close();
      }
    },
  };
}
