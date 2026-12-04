import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexEnvironment, codexInvocation, codexOutput, resolveCodexCommand } from "./codex-cli.mts";

test("resolves Codex absolutely and prefers native executables over script shims", () => {
  const command = "C:\\Tools\\codex.exe";
  assert.equal(resolveCodexCommand({ platform: "win32", env: { Path: "C:\\Shims;C:\\Tools" },
    isExecutable: (file) => file === command || file === "C:\\Shims\\codex.cmd" }), command);
  const packaged = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_fixture\\codex.exe";
  assert.equal(resolveCodexCommand({ platform: "win32", env: { PATH: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_fixture" },
    isExecutable: (file) => file === packaged }), packaged);
  assert.equal(resolveCodexCommand({ platform: "linux", env: { PATH: ".:/tools" }, isExecutable: () => true }), "/tools/codex");
  assert.throws(() => resolveCodexCommand({ platform: "win32", env: { Path: "." } }), { code: "ENOENT" });
  assert.throws(() => resolveCodexCommand({ platform: "linux", env: { PATH: "" } }), { code: "ENOENT" });
});

const packaged = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_fixture\\codex.exe";
const windows = { SystemRoot: "C:\\Windows" };
const cmd = "C:\\Windows\\System32\\cmd.exe";

test("uses a fixed cmd program and fresh, case-insensitive operand transport for packaged Codex", () => {
  const args = ["plugin", "marketplace", "add", "./Synthetic marché (test)", "--json"];
  const environment = { ...windows, ComSpec: "D:\\Untrusted\\cmd.exe", WINDIR: "D:\\Fake",
    kherep_codex_executable: "stale", Kherep_Codex_Operand: "stale", KEEP: "yes" };
  const invocation = codexInvocation(packaged, args, "win32", environment);
  assert.deepEqual(invocation, {
    command: cmd,
    args: ["/d", "/v:off", "/s", "/c", '""%KHEREP_CODEX_EXECUTABLE%" plugin marketplace add "%KHEREP_CODEX_OPERAND%" --json"'],
    windowsVerbatimArguments: true,
    env: { ...windows, ComSpec: environment.ComSpec, WINDIR: environment.WINDIR, KEEP: "yes",
      KHEREP_CODEX_EXECUTABLE: packaged, KHEREP_CODEX_OPERAND: args[3] },
  });
  assert.equal(environment.Kherep_Codex_Operand, "stale");
});

test("limits the packaged launcher to supported command and operand forms", () => {
  for (const [args, expected] of [
    [["--version"], '""%KHEREP_CODEX_EXECUTABLE%" --version"'],
    [["plugin", "marketplace", "list", "--json"], '""%KHEREP_CODEX_EXECUTABLE%" plugin marketplace list --json"'],
    [["plugin", "marketplace", "remove", "kherep", "--json"], '""%KHEREP_CODEX_EXECUTABLE%" plugin marketplace remove "%KHEREP_CODEX_OPERAND%" --json"'],
    [["plugin", "add", "kherep-maestro@kherep"], '""%KHEREP_CODEX_EXECUTABLE%" plugin add "%KHEREP_CODEX_OPERAND%""'],
  ] as const) {
    assert.equal(codexInvocation(packaged, [...args], "win32", windows).args[4], expected);
  }
  for (const operand of ["./", "./..", "./touch.", "./nested/dir", "./ends\\", "./literal%", "./literal!",
    './literal"', "./literal^", "./literal\r", "./literal\u0000"]) {
    assert.throws(() => codexInvocation(packaged, ["plugin", "marketplace", "add", operand, "--json"], "win32", windows), /packaged Codex/i);
  }
  for (const args of [["exec", "synthetic"], ["plugin", "add", "foreign@kherep"],
    ["plugin", "marketplace", "remove", "foreign", "--json"],
    ["plugin", "marketplace", "list", "--json", "extra"]]) {
    assert.throws(() => codexInvocation(packaged, args, "win32", windows), /packaged Codex/i);
  }
  for (const file of [String.raw`\\server\share\WindowsApps\codex.exe`, packaged.replace("Program Files", "Program%Files")]) {
    assert.throws(() => codexInvocation(file, ["--version"], "win32", windows), /packaged Codex/i);
  }
  for (const SystemRoot of [undefined, "Windows", String.raw`\\server\share`, String.raw`C:\Windows\..\Synthetic`]) {
    assert.throws(() => codexInvocation(packaged, ["--version"], "win32", { SystemRoot, ComSpec: cmd, WINDIR: "C:\\Windows" }), /SystemRoot/);
  }
});

test("uses argv for Windows executables and only the verified npm launcher for shims", () => {
  const args = ["--version"];
  for (const command of ["C:\\Tools\\codex.exe", "C:\\Tools\\codex.com"]) {
    assert.deepEqual(codexInvocation(command, args, "win32", {}), { command, args });
  }
  const shim = "C:\\Tools\\codex.cmd";
  const launcher = "C:\\Tools\\node_modules\\@openai\\codex\\bin\\codex.js";
  assert.deepEqual(codexInvocation(shim, args, "win32", {}, file => file === launcher),
    { command: process.execPath, args: [launcher, "--version"] });
  for (const file of [shim, "C:\\Tools\\codex.bat", "C:\\Tools\\other.cmd"]) {
    assert.throws(() => codexInvocation(file, args, "win32", windows, () => false), /shim|unsupported/i);
  }
  assert.throws(() => codexInvocation("codex", args, "win32", windows), /absolute/);
});

test("native cmd passes the packaged marketplace path as one benign argument", { skip: process.platform !== "win32" }, (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "codex-argv-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const directory = path.join(fixture, "WindowsApps", "Synthetic fixture (é)");
  fs.mkdirSync(directory, { recursive: true });
  const executable = path.join(directory, "codex.exe");
  fs.copyFileSync(process.execPath, executable);
  fs.writeFileSync(path.join(fixture, "plugin"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  const requested = ["plugin", "marketplace", "add", "./Synthetic marché (test)", "--json"];
  const invocation = codexInvocation(executable, requested, "win32", { SystemRoot: process.env.SystemRoot });
  const { command, args, env, windowsVerbatimArguments } = invocation;
  assert.equal(command, path.win32.join(process.env.SystemRoot!, "System32", "cmd.exe"));
  assert.equal(windowsVerbatimArguments, true);
  const child = spawnSync(command, args, { cwd: fixture, env, windowsVerbatimArguments, shell: false, encoding: "utf8" });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), requested.slice(1));
});

test("uses direct invocation outside Windows", () => {
  assert.deepEqual(codexInvocation("codex", ["--version"], "darwin"), {
    command: "codex",
    args: ["--version"],
  });
});

test("omits the default CODEX_HOME for packaged Windows Codex", () => {
  const environment = { CODEX_HOME: "C:\\Users\\fixture\\.codex", KEEP: "yes" };
  assert.deepEqual(
    codexEnvironment(environment.CODEX_HOME, "win32", environment, "C:\\Users\\fixture"),
    { KEEP: "yes" },
  );
});

test("preserves an explicit non-default CODEX_HOME", () => {
  assert.deepEqual(
    codexEnvironment("D:\\Codex", "win32", { KEEP: "yes" }, "C:\\Users\\fixture"),
    { KEEP: "yes", CODEX_HOME: "D:\\Codex" },
  );
});

test("keeps stderr out of output that is parsed as a document", () => {
  // The warning Codex prints when CODEX_HOME lies under a temporary directory (#55).
  const stdout = '{\n  "marketplaces": []\n}\n';
  const stderr = "WARNING: proceeding, even though we could not create PATH aliases: Refusing to create helper binaries under temporary dir\n";
  assert.deepEqual(JSON.parse(codexOutput(stdout, stderr, true)), { marketplaces: [] });
  assert.throws(() => JSON.parse(codexOutput(stdout, stderr)));
  assert.equal(codexOutput("out\n", "err\n"), "out\n\nerr");
  assert.equal(codexOutput(null, "err", true), "");
});
