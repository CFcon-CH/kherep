import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

const source = fs.readFileSync(new URL("./kb-recall-cache.mts", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const slot = source.slice(source.indexOf("  $file = [IO.Path]::Combine($leaf, $fields[2])"), source.indexOf("  [Console]::Out.Write('ok')"));
const frame = source.slice(source.indexOf("  if ($fields.Length -ne 3"), source.indexOf("  $leaf = $fields[1]"));
const enumerate = "    $slotEntries = [IO.Directory]::GetFileSystemEntries($leaf, $fields[2], [IO.SearchOption]::TopDirectoryOnly)";
const checkFile = "  if (-not $create -or $slotPresent) { CheckPath $file $leaf }";

test("Windows cache writes use a single exact leaf enumeration after the leaf guard", () => {
  assert.ok(source.indexOf("  CheckPath $leaf $leaf") < source.indexOf(enumerate));
  assert.equal(slot.split(enumerate).length, 2);
  assert.ok(slot.indexOf("  if ($create) {") < slot.indexOf(enumerate));
  assert.equal(slot.split(checkFile).length, 2);
  assert.doesNotMatch(slot, /Test-Path|File\]::Exists/);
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
      "$fields = @([Console]::ReadLine(), [Console]::ReadLine(), [Console]::ReadLine())",
      "try {", frame, "  $leaf = $fields[1]", block,
      "  [Console]::Out.Write($script:disposition)",
      "} catch { [Console]::Out.Write('refused') }",
    ].join("\n");
    const result = spawnSync(command, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      input: [mode, leaf, name].join("\n") + "\n", encoding: "utf8", timeout: 20_000, windowsHide: true,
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
