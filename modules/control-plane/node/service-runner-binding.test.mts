import assert from "node:assert/strict";
import test from "node:test";

import { resolveServiceRunnerBinding, windowsRunnerRead } from "./service-runner-binding.mts";
import { invokeNative, type NativeSpawn } from "./service-windows-invoke.mts";

const profile = "C:\\Users\\synthetic token profile";
const temp = "C:\\Users\\synthetic token profile\\AppData\\Local\\Temp";
const parent = {
  SystemRoot: "C:\\Windows",
  TEMP: "C:\\synthetic parent temp",
  TMP: "C:\\synthetic parent tmp",
  USERPROFILE: "C:\\synthetic parent profile",
  PATH: "C:\\synthetic parent bin",
};
const directory = { isDirectory: () => true, isSymbolicLink: () => false };
const options = { encoding: "utf8", env: {
  KHEREP_SERVICE_PAYLOAD: "synthetic-payload",
  TEMP: "C:\\synthetic invocation temp",
} } as const;

test("runner passes only its checked token profile Temp to Windows PowerShell", () => {
  const checked: string[] = [];
  const calls: Parameters<NativeSpawn>[] = [];
  const spawn: NativeSpawn = (...args) => {
    calls.push(args);
    return { pid: 1, status: 0, signal: null, stdout: "", stderr: "", output: ["", "", ""] };
  };
  const reader = windowsRunnerRead({ env: parent, home: () => profile, lstat: file => {
    checked.push(file);
    return directory;
  }, spawn });

  reader.spawn!("untrusted.exe", ["-NoProfile"], options);

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile"], {
      encoding: "utf8",
      env: {
        SystemRoot: "C:\\Windows",
        WINDIR: "C:\\Windows",
        PATH: "C:\\Windows\\System32",
        PSModulePath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
        TEMP: temp,
        TMP: temp,
        USERPROFILE: profile,
        KHEREP_SERVICE_PAYLOAD: "synthetic-payload",
      },
    },
  ]);
  assert.deepEqual(checked, [temp]);
});

const cases = [
  { name: "missing", lstat: () => { throw Object.assign(new Error("synthetic raw path"), { code: "ENOENT" }); } },
  { name: "non-directory", lstat: () => ({ ...directory, isDirectory: () => false }) },
  { name: "symbolic link", lstat: () => ({ ...directory, isSymbolicLink: () => true }) },
  { name: "inaccessible", lstat: () => { throw Object.assign(new Error("synthetic raw path"), { code: "EACCES" }); } },
  { name: "unavailable token profile", home: () => { throw new Error("synthetic raw profile detail"); } },
  { name: "relative token profile", home: () => "C:relative\\profile" },
];

for (const scenario of cases) {
  test("runner refuses " + scenario.name + " before starting PowerShell", async () => {
    const claim = { configDir: "C:\\synthetic state", workspace: "C:\\synthetic workspace", serviceName: "synthetic" };
    let calls = 0;
    await assert.rejects(resolveServiceRunnerBinding(claim, async () => {
      const reader = windowsRunnerRead({
        env: parent,
        home: scenario.home ?? (() => profile),
        lstat: scenario.lstat ?? (() => assert.fail("invalid profile reached lstat")),
        spawn: () => { calls += 1; throw new Error("synthetic spawn detail"); },
      });
      invokeNative("task-read", "", {}, 100, reader);
      return null;
    }), { message: "Windows service runner profile Temp directory is unavailable" });
    assert.equal(calls, 0);
  });
}

test("runner refuses missing and relative Windows system roots before reading the token profile", () => {
  for (const env of [{}, { SystemRoot: "relative-system" }]) {
    assert.throws(() => windowsRunnerRead({
      env,
      home: () => assert.fail("invalid system root reached the profile"),
      spawn: () => assert.fail("invalid system root reached PowerShell"),
    }), { message: "Windows system root is unavailable" });
  }
});

test("resolver keeps an ordinary reader error and a missing binding private", async () => {
  const claim = { configDir: "C:\\synthetic state", workspace: "C:\\synthetic workspace", serviceName: "synthetic" };
  const unavailable = { message: "installed service runner authority unavailable" };
  await assert.rejects(resolveServiceRunnerBinding(claim, async () => {
    throw new Error("synthetic private reader detail");
  }), unavailable);
  await assert.rejects(resolveServiceRunnerBinding(claim, async () => null), unavailable);
});
