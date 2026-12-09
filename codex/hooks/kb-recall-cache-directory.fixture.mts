import assert from "node:assert/strict";
import childProcess, { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { observeRawWindowsAclClose } from "./kb-recall-cache-close.fixture.mts";
import { installWindowsCacheDiagnostic } from "./kb-recall-cache-frame.fixture.mts";
import { rankingCache, type RankingHint } from "./kb-recall-cache.mts";

const CREATE_PRIVATE_DIRECTORY = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true))
  $target = $reader.ReadToEnd()
  $parent = [IO.Path]::GetDirectoryName($target)
  if (![IO.Directory]::Exists($parent) -or [IO.File]::Exists($target) -or [IO.Directory]::Exists($target)) { exit 1 }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $rules = [Security.AccessControl.DirectorySecurity]::new()
  $rules.SetOwner($identity)
  $rules.SetAccessRuleProtection($true, $false)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  $rules.SetAccessRule($rule)
  [void][IO.Directory]::CreateDirectory($target, $rules)
  [Console]::Out.Write('ok')
} catch { exit 1 }
`;


const DELETE_EMPTY_PRIVATE_DIRECTORY = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true))
  $target = $reader.ReadToEnd()
  $attrs = [IO.File]::GetAttributes($target)
  if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
    ($attrs -band [IO.FileAttributes]::Directory) -eq 0) { exit 1 }
  $sections = [Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner
  $acl = [IO.Directory]::GetAccessControl($target, $sections)
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
  if ($raw.Owner.Value -ne $identity.Value -or !$acl.AreAccessRulesProtected -or
    $null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -ne 1) { exit 1 }
  # AccessAllowed, ObjectInherit and ContainerInherit.
  $rule = $raw.DiscretionaryAcl[0]
  if ($rule -isnot [Security.AccessControl.CommonAce] -or $rule.IsCallback -or
    [int]$rule.AceType -ne 0 -or
    $rule.SecurityIdentifier.Value -ne $identity.Value -or
    $rule.AccessMask -ne [int][Security.AccessControl.FileSystemRights]::FullControl -or
    [int]$rule.AceFlags -ne 3) { exit 1 }
  [IO.Directory]::Delete($target, $false)
  [Console]::Out.Write('ok')
} catch { exit 1 }
`;

function runFixtureCommand(script: string, directory: string): boolean {
  const child = spawnSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      input: directory, encoding: "utf8", windowsHide: true, timeout: 4_000, maxBuffer: 4096,
    });
  return child.status === 0 && !child.error && !child.stderr && child.stdout === "ok";
}

function isExpectedDirectory(parent: string, directory: string): boolean {
  const resolved = fs.realpathSync.native(directory);
  return resolved.toLowerCase() === directory.toLowerCase() &&
    path.dirname(resolved).toLowerCase() === parent.toLowerCase();
}

function discardUnacknowledgedFixture(parent: string, directory: string): boolean {
  try {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return true;
    return stat.isDirectory() && !stat.isSymbolicLink() && isExpectedDirectory(parent, directory) &&
      runFixtureCommand(DELETE_EMPTY_PRIVATE_DIRECTORY, directory);
  } catch { return false; }
}

export function windowsCacheFixtureArea(): () => string | undefined {
  let directory: string | undefined;
  let cleanup: (() => void) | undefined;
  if (process.platform === "win32") {
    before(async () => {
      directory = await privateWindowsCacheFixture(remove => { cleanup = remove; });
    });
    after(() => cleanup?.());
  }
  return () => directory;
}

async function privateWindowsCacheFixture(after: (cleanup: () => void) => void): Promise<string> {
  const directory = provisionPrivateWindowsCacheFixture(after);
  // The production writer and reader must admit the cold fixture without trace instrumentation.
  await attestWindowsCacheFixture(() => checkWindowsCacheFixture(directory));
  return directory;
}

export function provisionPrivateWindowsCacheFixture(after: (cleanup: () => void) => void): string {
  // Hosted checkout and temp directories can inherit broad write access.
  const parent = path.resolve(os.homedir());
  const directory = path.join(parent, "kherep-test-cache-" + randomUUID());
  let parentVerified = false;
  try {
    parentVerified = fs.realpathSync.native(parent).toLowerCase() === parent.toLowerCase() &&
      !fs.lstatSync(directory, { throwIfNoEntry: false });
  } catch { /* A failed path check cannot establish a safe fixture parent. */ }
  assert.ok(parentVerified, "Windows cache fixture profile path could not be verified");

  if (!runFixtureCommand(CREATE_PRIVATE_DIRECTORY, directory)) {
    assert.ok(discardUnacknowledgedFixture(parent, directory),
      "Windows cache fixture creation failed and its incomplete directory could not be verified and removed");
    assert.fail("Windows cache fixture could not create a protected directory");
  }

  after(() => removePrivateWindowsFixture(parent, directory));

  return directory;
}

async function checkWindowsCacheFixture(directory: string): Promise<boolean> {
  const check = rankingCache(directory, ["synthetic", "SYNTH", "model", "fixture", "ancestry"]);
  const hint: RankingHint = { binding: "e".repeat(64), ids: ["37"], truncated: false, createdAt: 2_000_000 };
  await check.write(hint, hint.createdAt);
  return isDeepStrictEqual(check.read(hint.createdAt), hint);
}

type FixtureComparison = { check: () => Promise<boolean | undefined>, report: (line: string) => void };

export async function attestWindowsCacheFixture(raw: () => Promise<boolean>, comparison?: FixtureComparison): Promise<void> {
  let admitted: boolean;
  try {
    admitted = await raw();
  } catch (error) {
    comparison?.report("Windows ACL cold fixture: raw=unavailable, traced=unavailable, reason=raw-error");
    throw error;
  }
  let traced: boolean | undefined;
  if (comparison) {
    let reason = "";
    try {
      traced = await comparison.check();
    } catch {
      reason = ", reason=secondary-error";
    }
    const traceOutcome = traced === undefined ? "unavailable" : traced ? "admitted" : "refused";
    comparison.report("Windows ACL cold fixture: raw=" + (admitted ? "admitted" : "refused") +
      ", traced=" + traceOutcome + reason);
  }
  assert.ok(admitted, "Windows cache fixture ancestry was refused by the native cache");
  if (comparison) assert.notEqual(traced, undefined, "Windows cache fixture timing comparison was unavailable");
}

export async function verifyWindowsCacheFixtureComparison(t: TestContext): Promise<void> {
  const cleanup = (remove: () => void) => t.after(remove);
  const rawRoot = provisionPrivateWindowsCacheFixture(cleanup);
  const close = observeRawWindowsAclClose(t.mock);
  await attestWindowsCacheFixture(async () => {
    try {
      return await checkWindowsCacheFixture(rawRoot);
    } finally {
      close.restore();
    }
  }, {
    report: line => t.diagnostic(line),
    async check() {
      const rawClose = await close.wait();
      t.diagnostic("Windows ACL raw-close: " + rawClose.status + ", physical=" + rawClose.category +
        ", parent-kill=" + close.parentKillOrder());
      if (!rawClose.observed) return undefined;
      const traceRoot = provisionPrivateWindowsCacheFixture(cleanup);
      const trace: string[] = [];
      const restore = installWindowsCacheDiagnostic(t.mock, line => trace.push(line), true);
      let admitted: boolean;
      try {
        admitted = await checkWindowsCacheFixture(traceRoot);
      } finally {
        try {
          await restore();
        } finally {
          for (const line of trace) t.diagnostic(line);
        }
      }
      const writeMeasured = trace.some(line => /^Windows ACL write: (?:child-(?:completed|refused|signalled)|unexpected-output),/.test(line));
      const readMeasured = trace.some(line => /^Windows ACL read: (?:child-(?:completed|refused)|deadline|unexpected-output),/.test(line));
      const readNotStarted = trace.includes("Windows ACL read: child-not-started");
      return writeMeasured && (readMeasured || readNotStarted) ? admitted : undefined;
    },
  });
}

export function removePrivateWindowsFixture(parent: string, directory: string): void {
  let removed = false;
  try {
    if (isExpectedDirectory(parent, directory)) {
      fs.rmSync(directory, { recursive: true });
      removed = true;
    }
  } catch { /* Do not expose native path or permission diagnostics. */ }
  assert.ok(removed, "Windows cache fixture could not safely remove its directory");
}

export async function verifyLostWindowsFixtureReply(t: TestContext): Promise<void> {
  const launch = spawnSync;
  let created: string | undefined;
  const mock = t.mock.method(childProcess, "spawnSync",
    (command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => {
      const result = launch(command, args, options);
      if (args.at(-1) !== CREATE_PRIVATE_DIRECTORY) return result;
      assert.ok(typeof options.input === "string" && result.status === 0 && result.stdout === "ok");
      created = options.input;
      return { ...result, status: null, stdout: "", error: new Error("synthetic lost acknowledgement") };
    });
  syncBuiltinESMExports();
  try {
    await assert.rejects(privateWindowsCacheFixture(cleanup => t.after(cleanup)), {
      message: "Windows cache fixture could not create a protected directory",
    });
    assert.ok(created && !fs.existsSync(created), "unacknowledged fixture directory was retained");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    // A red regression may leave our known empty fixture. Never remove another directory.
    if (created) {
      assert.ok(discardUnacknowledgedFixture(path.resolve(os.homedir()), created),
        "Could not safely clean up the lost-reply regression fixture");
    }
  }
}
