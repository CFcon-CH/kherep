import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildDiagnosticEnvironment, parseDiagnosticOutput, runDiagnostic } from "./windows-mcp-diagnostic.mts";

// Failure codes of the Windows MCP diagnostic, driven through its platform,
// environment and spawn parameters so that every host runs them.

const SOURCE: NodeJS.ProcessEnv = { SystemRoot: "C:\\Windows", TEMP: "C:\\Temp" };
const MINIMAL = ["KHEREP_DIAG|version|5.1", "KHEREP_DIAG|phase|entered|1", "KHEREP_DIAG|phase|done|2", ""].join("\n");
const ENTRY = fileURLToPath(new URL("./windows-mcp-diagnostic.mts", import.meta.url));

test("the environment falls back to WINDIR and is empty without an absolute Windows root", () => {
  assert.equal(buildDiagnosticEnvironment({ WINDIR: "C:\\Win" }, "current").SystemRoot, "C:\\Win");
  assert.deepEqual(buildDiagnosticEnvironment({}, "current"), {});
  assert.deepEqual(buildDiagnosticEnvironment({ SystemRoot: "relative\\Windows" }, "system-plus"), {});
  const plus = buildDiagnosticEnvironment({ SystemRoot: "C:\\Windows", ComSpec: "cmd.exe" }, "system-plus");
  assert.equal(plus.ComSpec, undefined, "a relative value is dropped");
  assert.equal(plus.KHEREP_DIAG_FILE, undefined);
});

test("the parser rejects empty, overlong, unversioned and truncated output", () => {
  assert.deepEqual(parseDiagnosticOutput(MINIMAL, "minimal"), { powerShellVersion: "5.1", phases: { entered: 1, done: 2 } });
  assert.equal(parseDiagnosticOutput("", "minimal"), null);
  assert.equal(parseDiagnosticOutput(`${MINIMAL}KHEREP_DIAG|phase|done|3\n`, "minimal"), null);
  assert.equal(parseDiagnosticOutput(MINIMAL.replace("version|5.1", "version|five"), "minimal"), null);
  assert.equal(parseDiagnosticOutput(MINIMAL.replace("KHEREP_DIAG|phase|done|2\n", ""), "minimal"), null);
});

test("a host other than Windows or a missing system root is an invalid environment", () => {
  let spawned = 0;
  const spawn = () => { spawned++; return { status: 0, signal: null, stdout: MINIMAL, stderr: "" }; };
  for (const deps of [{ platform: "linux" as const, sourceEnv: SOURCE }, { platform: "win32" as const, sourceEnv: {} }]) {
    const report = runDiagnostic("minimal", "current", { ...deps, spawn });
    assert.equal(report.code, "diagnostic_environment_invalid");
    assert.equal(report.exitStatus, "none");
  }
  assert.equal(spawned, 0);
});

test("a throwing spawn and a failing child map to fixed codes", () => {
  const thrown = runDiagnostic("minimal", "current", { platform: "win32", sourceEnv: SOURCE,
    spawn: () => { throw new Error("synthetic spawn failure"); } });
  assert.equal(thrown.code, "diagnostic_spawn_failed");
  const nonzero = runDiagnostic("minimal", "current", { platform: "win32", sourceEnv: SOURCE,
    spawn: () => ({ status: 3, signal: null, stdout: "KHEREP_DIAG|version|5.1\n", stderr: "" }) });
  assert.deepEqual([nonzero.code, nonzero.exitStatus, nonzero.powerShellVersion], ["diagnostic_child_failed", "nonzero", "5.1"]);
  const errored = runDiagnostic("minimal", "current", { platform: "win32", sourceEnv: SOURCE,
    spawn: () => ({ status: 0, signal: null, stdout: MINIMAL, stderr: "", error: Object.assign(new Error("x"), { code: "EPIPE" }) }) });
  assert.equal(errored.code, "diagnostic_child_failed");
});

test("the entry point reports invalid arguments with exit code 1", () => {
  for (const args of [[], ["--probe=minimal", "--environment=other"], ["--probe=other", "--environment=current"]]) {
    const result = spawnSync(process.execPath, [ENTRY, ...args], { encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).code, "diagnostic_arguments_invalid");
  }
  assert.ok(fs.existsSync(ENTRY));
});
