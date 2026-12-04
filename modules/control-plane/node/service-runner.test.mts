import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { parseServiceRunnerArgs, stopOnSignals, timestamped } from "./service-runner.mts";

test("the service runner accepts only an exact absolute managed binding", () => {
  const config = path.resolve("config");
  const workspace = path.resolve("workspace");
  assert.deepEqual(parseServiceRunnerArgs(["--config-dir", config, "--service-name", "com.example.node", "--workspace", workspace], "darwin"),
    { configDir: config, serviceName: "com.example.node", workspace });
  assert.throws(() => parseServiceRunnerArgs(["--config-dir", "relative", "--service-name", "x", "--workspace", workspace], "darwin"), /absolute/);
  assert.throws(() => parseServiceRunnerArgs(["--config-dir", config, "--service-name", "x", "--workspace", workspace, "--foreign", "x"], "darwin"), /usage/);
});

test("the service runner accepts Windows task names without weakening macOS labels", () => {
  const config = path.resolve("config");
  const workspace = path.resolve("workspace");
  const windows = ["--config-dir", config, "--service-name", "Kherep & Node", "--task-path", "\\Example\\", "--workspace", workspace];
  assert.deepEqual(parseServiceRunnerArgs(windows, "win32"),
    { configDir: config, serviceName: "Kherep & Node", taskPath: "\\Example\\", workspace });
  assert.throws(() => parseServiceRunnerArgs(windows, "darwin"), /task path applies only to Windows/);
  assert.throws(() => parseServiceRunnerArgs(windows.filter((value, index) => index < 4 || index > 5), "darwin"), /invalid service name/);
});

// Issue #420: the service log and the foreground daemon carry a time on every line.
test("a daemon log line passes through with an ISO timestamp in front", () => {
  const lines: string[] = [];
  timestamped((line) => lines.push(line))("kherep-node: connected as synthetic-node");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z kherep-node: connected as synthetic-node$/);
});

test("the service runner CLI refuses unknown options before reading a service binding", () => {
  const entry = path.join(import.meta.dirname, "service-runner.mts");
  const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", entry, "--unexpected"],
    { encoding: "utf8", timeout: 10_000, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /^\d{4}-\d{2}-\d{2}T[^ ]+Z kherep-node service: usage: service-runner --config-dir <absolute> --service-name <name> \[--task-path <path>\] --workspace <absolute>\n$/);
});

test("the service runner registers shutdown callbacks for the three supported signals", t => {
  const callbacks = new Map<string, () => void>();
  const mocked = t.mock.method(process, "once", (signal: string, callback: () => void) => {
    callbacks.set(signal, callback);
    return process;
  });
  let stops = 0;
  try { stopOnSignals({ stop: () => { stops++; } }); }
  finally { mocked.mock.restore(); }
  assert.deepEqual([...callbacks.keys()], ["SIGINT", "SIGTERM", "SIGHUP"]);
  assert.equal(stops, 0);
  for (const callback of callbacks.values()) callback();
  assert.equal(stops, 3);
});
