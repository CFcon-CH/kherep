import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";

const MAX_BYTES = 1024;
const TTL_MS = 600_000;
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
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$me = $identity.Value
$trusted = @($me, 'S-1-5-18', 'S-1-5-32-544')
function CheckPath($target, $leaf) {
  $at = $target
  for ($depth = 0; $depth -lt 64; $depth++) {
    $attributes = [int][IO.File]::GetAttributes($at)
    $directory = ($attributes -band 16) -ne 0
    if (($attributes -band 1024) -ne 0 -or ($at -ne $target -and -not $directory)) { throw 'unsafe cache path' }
    $isRoot = $at -eq [IO.Path]::GetPathRoot($at)
    $private = $at -eq $leaf -or $at.StartsWith($leaf + '\', [StringComparison]::OrdinalIgnoreCase)
    $acl = Get-Acl -LiteralPath $at -ErrorAction Stop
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
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $leaf = $request.directory
  if ($leaf -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFullPath($leaf) -ne $leaf -or
    $leaf.Substring(2).Contains(':') -or $leaf.Length -gt 3800 -or
    $leaf -notmatch '\\\.cache\\kherep-recall-rankings$' -or $request.file -notmatch '^[a-f0-9]{2}\.json$') { throw 'unsafe cache target' }
  $parent = [IO.Path]::GetDirectoryName($leaf)
  if ($request.create -and -not [IO.Directory]::Exists($leaf)) {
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
  $file = [IO.Path]::Combine($leaf, $request.file)
  # Test-Path also recognizes dangling links, which GetAttributes must reject.
  if (-not $request.create -or (Test-Path -LiteralPath $file)) { CheckPath $file $leaf }
  [Console]::Out.Write('ok')
} catch { exit 1 }
`;

function checkWindows(directory: string, file: string, create: boolean): void {
  const system = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0";
  const result = spawnSync(path.join(system, "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_CACHE_ACL], {
    input: JSON.stringify({ directory, file, create }), encoding: "utf8", windowsHide: true, timeout: 2500, maxBuffer: 4096,
    env: { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", PSModulePath: path.join(system, "Modules") },
  });
  if (result.status !== 0 || result.signal || result.error || result.stderr || result.stdout !== "ok") throw new Error("unsafe cache path");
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

export function rankingCache(home: string, scope: readonly string[]) {
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  const directory = path.join(home, ".cache", "kherep-recall-rankings");
  // At most 256 slots. Colliding keys miss, and no stale index grows on disk.
  const name = key.slice(0, 2) + ".json";
  const file = path.join(directory, name);
  return {
    read(now = Date.now()): RankingHint | undefined {
      try {
        const before = fs.lstatSync(file);
        if (process.platform === "win32") checkWindows(directory, name, false);
        else checkPosix(directory, true);
        const entry = readEntry(file, before);
        if (!valid(entry, key, now)) return;
        const { binding, ids, truncated, createdAt } = entry;
        return { binding, ids, truncated, createdAt };
      } catch {
        // The ordinary authenticated broker route remains available.
      }
    },
    write(hint: RankingHint, now = Date.now()): void {
      const entry: Entry = { key, ...hint };
      if (!valid(entry, key, now)) return;
      const temporary = file + "." + randomUUID();
      let created = false;
      try {
        if (process.platform === "win32") checkWindows(directory, name, true);
        else {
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
      }
    },
  };
}
