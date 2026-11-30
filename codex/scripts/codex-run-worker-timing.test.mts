import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareWorkerTiming, workerTimingEnabled } from "./codex-run-worker-timing.mts";

test("worker timing is enabled only for the GitHub Windows lane", () => {
  assert.equal(workerTimingEnabled("win32", "win32", "true"), true);
  assert.equal(workerTimingEnabled("win32", "win32", undefined), false);
  assert.equal(workerTimingEnabled("win32", "linux", "true"), false);
  assert.equal(workerTimingEnabled("linux", "win32", "true"), false);
});

test("the preload reports exact selected test workers without stdout or temp-path output", async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-worker-fixture-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const file = "selected.test.mts";
  fs.writeFileSync(path.join(repo, file), 'import { test } from "node:test"; test("synthetic worker sample", async () => { await new Promise(resolve => setTimeout(resolve, 220)); });\n');
  const lines: string[] = [];
  const timing = prepareWorkerTiming(repo, [file], line => lines.push(line));
  try {
    const env = { ...process.env, ...timing.environment };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ["--test", "--test-reporter=tap", ...timing.args, file], {
      cwd: repo, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const timer = setInterval(() => timing.report(child.pid, true), 25);
    try {
      const exit = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
      assert.equal(exit, 0, stderr);
    } finally {
      clearInterval(timer);
      timing.report(child.pid, false);
    }
    const pid = child.pid!;
    assert.match(stdout, /ok 1 - synthetic worker sample/);
    assert.doesNotMatch(stdout + stderr, /codex-worker-timing:/);
    const started = lines.filter(line => line.includes("start "));
    const exited = lines.filter(line => line.includes("exit "));
    assert.equal(started.length, 1);
    assert.equal(exited.length, 1);
    assert.match(started[0], new RegExp("^codex-worker-timing: start file=selected\\.test\\.mts pid=\\d+ ppid=" + pid));
    assert.match(exited[0], /file=selected\.test\.mts pid=\d+ ppid=\d+ wall-ms=\d+ cpu-ms=\d+ code=0$/);
    assert.ok(lines.some(line => line.includes("active=1") && line.includes(file)), "worker was visible before its TAP outcome");
    assert.ok(!lines.join("\n").includes(repo));
    assert.ok(!lines.join("\n").includes(timing.directory));
  } finally { timing.close(); }
});

test("timing ignores wrong-parent and unselected records and bounds active details", () => {
  const lines: string[] = [];
  const files = Array.from({ length: 14 }, (_, i) => "sample-" + i + ".test.mts");
  const timing = prepareWorkerTiming(process.cwd(), files, line => lines.push(line));
  try {
    const save = (pid: number, file: string, ppid: number): void => {
      const nonce = pid.toString(16).padStart(32, "0");
      fs.writeFileSync(path.join(timing.directory, pid + "." + nonce + ".start.json"),
        JSON.stringify({ file, pid, ppid, started: Date.now() - 1000, nonce }));
    };
    files.forEach((file, i) => save(i + 10, file, 3));
    save(24, "wrong-parent.test.mts", 4);
    save(25, "../out-of-scope.test.mts", 3);
    save(26, files[0], 4);
    timing.report(3, true);
    const heartbeat = lines.at(-1) ?? "";
    assert.match(heartbeat, /active=14/);
    assert.match(heartbeat, /omitted=6/);
    assert.doesNotMatch(lines.join("\n"), /wrong-parent|out-of-scope|pid=26/);
    assert.equal(lines.filter(line => line.includes("start ")).length, 14);
    timing.report(3, false);
    assert.equal(lines.filter(line => line.includes("start ")).length, 14);
  } finally { timing.close(); }
});

test("timing records both workers when the operating system reuses a PID", () => {
  const lines: string[] = [];
  const files = ["first.test.mts", "second.test.mts"];
  const timing = prepareWorkerTiming(process.cwd(), files, line => lines.push(line));
  try {
    const pid = 42, ppid = 24;
    const started = Date.now() - 1000;
    const first = { file: files[0], pid, ppid, started, nonce: "a".repeat(32) };
    const second = { file: files[1], pid, ppid, started: started + 100, nonce: "b".repeat(32) };
    const save = (phase: "start" | "exit", identity: typeof first, markerNonce = identity.nonce): void => {
      const value = phase === "start" ? identity : { ...identity, wallMs: 25, cpuMs: 5, code: 0 };
      fs.writeFileSync(path.join(timing.directory, identity.pid + "." + markerNonce + "." + phase + ".json"), JSON.stringify(value));
    };
    save("start", first);
    save("exit", first);
    timing.report(ppid, true);
    assert.match(lines.at(-1) ?? "", /selected=2 started=1 exited=1 active=0/);

    save("start", { ...second, pid: pid + 1, nonce: first.nonce });
    timing.report(ppid, true);
    assert.match(lines.at(-1) ?? "", /selected=2 started=1 exited=1 active=0/);

    save("start", second);
    save("exit", { ...second, nonce: "c".repeat(32) });
    save("exit", second, "d".repeat(32));
    save("exit", { ...second, started });
    timing.report(ppid, true);
    assert.match(lines.at(-1) ?? "", /selected=2 started=2 exited=1 active=1/);

    save("exit", second);
    timing.report(ppid, true);
    assert.match(lines.at(-1) ?? "", /selected=2 started=2 exited=2 active=0/);
    timing.report(ppid, false);
    assert.equal(lines.filter(line => line.includes("start ")).length, 2);
    assert.equal(lines.filter(line => line.includes("exit ")).length, 2);
    assert.ok(!lines.join("\n").includes(first.nonce));
    assert.ok(!lines.join("\n").includes(second.nonce));
  } finally { timing.close(); }
});
