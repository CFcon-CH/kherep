import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

const source = fs.readFileSync(new URL("./kb-recall-cache.mts", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const enumerate = "    $slotEntries = [IO.Directory]::GetFileSystemEntries($leaf, $fields[2], [IO.SearchOption]::TopDirectoryOnly)";
const checkFile = "  if (-not $create -or $slotPresent) { CheckPath $file $leaf }";
const slotEnd = source.indexOf(checkFile) + checkFile.length;
const slot = source.slice(source.indexOf("  $file = [IO.Path]::Combine($leaf, $fields[2])"), slotEnd);
const frame = source.slice(source.indexOf("  $create = [string]::Equals($fields[0]"), source.indexOf("  $leaf = $fields[1]"));
const NONCE = "6bf7c7aa-99f7-483c-8e28-18595dd5648b";

test("Windows cache writes use a single exact leaf enumeration after the leaf guard", () => {
  assert.ok(source.indexOf("  CheckPath $leaf $leaf") < source.indexOf(enumerate));
  assert.equal(slot.split(enumerate).length, 2);
  assert.ok(slot.indexOf("  if ($create) {") < slot.indexOf(enumerate));
  assert.equal(slot.split(checkFile).length, 2);
  assert.doesNotMatch(slot, /Test-Path|File\]::Exists/);
});

test("Windows prepares an empty file with a protected owner ACL after checking the final slot", () => {
  const afterSlot = source.slice(slotEnd, source.indexOf("  [Console]::Out.Write('ok')"));
  assert.match(afterSlot, /\[Security\.AccessControl\.FileSecurity\]::new\(\)/);
  assert.match(afterSlot, /\$security\.SetOwner\(\$identity\)/);
  assert.match(afterSlot, /\$security\.SetAccessRuleProtection\(\$true, \$false\)/);
  assert.match(afterSlot, /\[IO\.FileMode\]::CreateNew/);
  assert.match(afterSlot, /CheckPath \$temporary \$leaf/);
  assert.doesNotMatch(afterSlot, /\$stream\.Write\(/);
});

if (process.platform === "win32") {
  const command = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  function fixture(t: TestContext) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-slot-"));
    const entry = path.join(home, "ab.json");
    t.after(() => {
      fs.rmSync(entry, { force: true });
      fs.rmdirSync(home);
    });
    return { home, entry };
  }

  // Unit-test the slot block independently of the installed cache profile.
  // The CheckPath stand-in observes dispatch and uses the stock attributes and reparse rules.
  function run(leaf: string, name: string, mode: "write" | "read" = "write", block = slot): string {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$script:disposition = 'absent'",
      "function CheckPath($target, $leaf) {",
      "  $attributes = [int][IO.File]::GetAttributes($target)",
      "  if (($attributes -band 1024) -ne 0) { throw 'unsafe cache path' }",
      "  $script:disposition = 'checked'",
      "}",
      "try {",
      "$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true), $false)",
      "$fields = $reader.ReadToEnd().Split([char]10)",
      frame, "  $leaf = $fields[1]", block,
      "  [Console]::Out.Write($script:disposition)",
      "} catch { [Console]::Out.Write('refused') }",
    ].join("\n");
    const result = spawnSync(command, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      input: (mode === "write" ? [mode, leaf, name, NONCE] : [mode, leaf, name]).join("\n"),
      encoding: "utf8", timeout: 20_000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    return result.stdout;
  }

  test("Windows exact slot probe distinguishes absence, presence and a missing read", t => {
    const { home, entry } = fixture(t);
    assert.equal(run(home, "ab.json"), "absent");
    assert.equal(run(home, "ab.json", "read"), "refused");
    fs.writeFileSync(entry, "synthetic");
    assert.equal(run(home, "ab.json"), "checked");
    assert.equal(run(home, "ab.json", "read"), "checked");
  });

  test("Windows exact slot probe refuses a disappeared leaf and malformed slot names", t => {
    const { home } = fixture(t);
    assert.equal(run(path.join(home, "missing"), "ab.json"), "refused");
    assert.equal(run(home, "../ab.json"), "refused");
    assert.equal(run(home, "*.json"), "refused");
  });

  test("Windows slot result validation refuses ambiguous or mismatched entries", t => {
    const { home } = fixture(t);
    assert.ok(slot.includes(enumerate));
    for (const value of ["$null", "@($file, $file)", "@([IO.Path]::Combine($leaf, 'cd.json'))"]) {
      assert.equal(run(home, "ab.json", "write", slot.replace(enumerate, () => "    $slotEntries = " + value)), "refused");
    }
  });

  test("Windows slot probe refuses a dangling reparse entry when the fixture is supported", t => {
    const { home, entry } = fixture(t);
    const target = path.join(home, "owned-target");
    fs.mkdirSync(target);
    try {
      fs.symlinkSync(target, entry, "junction");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES" && code !== "ENOTSUP") throw error;
      t.diagnostic("native dangling-junction assertion unavailable: fixture creation refused");
      return;
    } finally {
      fs.rmdirSync(target);
    }
    assert.equal(fs.lstatSync(entry).isSymbolicLink(), true);
    assert.equal(run(home, "ab.json"), "refused");
    t.diagnostic("native dangling-junction assertion exercised");
  });
}
