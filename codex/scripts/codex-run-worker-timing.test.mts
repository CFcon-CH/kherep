import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { prepareWorkerTiming, workerTimingEnabled } from "./codex-run-worker-timing.mts";

function sampleRepo(t: TestContext, source: string): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-worker-fixture-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.writeFileSync(path.join(repo, "selected.test.mts"), source);
  return repo;
}

function startSample(repo: string, timing: ReturnType<typeof prepareWorkerTiming>) {
  const env = { ...process.env, ...timing.environment };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ["--test", "--test-reporter=tap", ...timing.args, "selected.test.mts"], {
    cwd: repo, env, timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const result = new Promise<{ exit: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", exit => resolve({ exit, stdout, stderr }));
  });
  return { child, result };
}

test("worker timing is enabled only for the GitHub Windows lane", () => {
  assert.equal(workerTimingEnabled("win32", "win32", "true"), true);
  assert.equal(workerTimingEnabled("win32", "win32", undefined), false);
  assert.equal(workerTimingEnabled("win32", "linux", "true"), false);
  assert.equal(workerTimingEnabled("linux", "win32", "true"), false);
});

test("the preload reports exact selected test workers without stdout or temp-path output", async t => {
  const repo = sampleRepo(t, 'import { test } from "node:test"; test("synthetic worker sample", async () => { await new Promise(resolve => setTimeout(resolve, 220)); });\n');
  const file = "selected.test.mts";
  const lines: string[] = [];
  const timing = prepareWorkerTiming(repo, [file], line => lines.push(line));
  try {
    const { child, result } = startSample(repo, timing);
    const timer = setInterval(() => timing.report(child.pid, true), 25);
    let stdout: string;
    let stderr: string;
    try {
      const { exit, ...output } = await result;
      ({ stdout, stderr } = output);
      assert.equal(exit, 0, "the synthetic worker failed");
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

test("an unreadable or oversized marker can be replaced and consumed once", t => {
  const lines: string[] = [];
  const file = "selected.test.mts";
  const timing = prepareWorkerTiming(process.cwd(), [file], line => lines.push(line));
  t.after(timing.close);
  const pid = 42, ppid = 24, nonce = "a".repeat(32);
  const marker = path.join(timing.directory, pid + "." + nonce + ".start.json");
  const identity = { file, pid, ppid, nonce, started: 1000 };
  for (const record of ["{", JSON.stringify({ ...identity, padding: "x".repeat(1024) })]) {
    fs.writeFileSync(marker, record);
    timing.report(ppid, true);
    assert.equal(lines.at(-1), "codex-worker-timing: selected=1 started=0 exited=0 active=0 omitted=0");
  }
  fs.writeFileSync(marker, JSON.stringify(identity));
  timing.report(ppid, false);
  timing.report(ppid, false);
  assert.deepEqual(lines.slice(2), ["codex-worker-timing: start file=selected.test.mts pid=42 ppid=24"]);
});

test("a missing timing directory reports once and recovers when restored", t => {
  const lines: string[] = [];
  const file = "selected.test.mts";
  const timing = prepareWorkerTiming(process.cwd(), [file], line => lines.push(line));
  t.after(timing.close);
  const parked = timing.directory + ".parked";
  fs.renameSync(timing.directory, parked);
  try {
    timing.report(undefined, true);
    assert.deepEqual(lines, []);
    timing.report(24, true);
    timing.report(24, true);
    assert.deepEqual(lines, ["codex-worker-timing: worker records unavailable"]);
  } finally {
    fs.renameSync(parked, timing.directory);
  }
  const nonce = "b".repeat(32);
  fs.writeFileSync(path.join(timing.directory, "42." + nonce + ".start.json"),
    JSON.stringify({ file, pid: 42, ppid: 24, nonce, started: 1000 }));
  timing.report(24, false);
  assert.deepEqual(lines, [
    "codex-worker-timing: worker records unavailable",
    "codex-worker-timing: start file=selected.test.mts pid=42 ppid=24",
  ]);
});

test("bad selection metadata leaves the selected worker's test result intact", async t => {
  const repo = sampleRepo(t, 'import { test } from "node:test"; test("synthetic worker sample", () => {});\n');
  const file = "selected.test.mts";
  const timing = prepareWorkerTiming(repo, [file]);
  t.after(timing.close);
  for (const selection of [
    "{",
    JSON.stringify({ repo: ".", files: [file] }),
    JSON.stringify({ repo, files: { [file]: true } }),
    JSON.stringify({ repo, files: [file], padding: "x".repeat(128_000) }),
  ]) {
    fs.writeFileSync(path.join(timing.directory, "selection.json"), selection);
    const { exit, stdout, stderr } = await startSample(repo, timing).result;
    assert.equal(exit, 0, "the synthetic worker failed");
    assert.match(stdout, /ok 1 - synthetic worker sample/);
    assert.ok(!stderr && !stdout.includes(repo) && !stdout.includes(timing.directory), "worker output contained diagnostics");
    assert.deepEqual(fs.readdirSync(timing.directory), ["selection.json"]);
  }
});

test("losing the timing directory during a test leaves its exit verdict intact", async t => {
  const repo = sampleRepo(t, `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { test } from "node:test";
    test("synthetic worker sample", () => {
      const directory = process.env.KHEREP_CODEX_TEST_TIMING;
      assert.ok(fs.readdirSync(directory).some(name => name.startsWith(process.pid + ".") && name.endsWith(".start.json")));
      fs.renameSync(directory, "parked-timing");
    });
  `);
  const lines: string[] = [];
  const timing = prepareWorkerTiming(repo, ["selected.test.mts"], line => lines.push(line));
  t.after(timing.close);
  const { child, result } = startSample(repo, timing);
  const { exit, stdout, stderr } = await result;
  assert.equal(exit, 0, "the synthetic worker failed after starting");
  assert.match(stdout, /ok 1 - synthetic worker sample/);
  assert.ok(!stderr && !stdout.includes(repo) && !stdout.includes(timing.directory), "worker output contained diagnostics");
  fs.renameSync(path.join(repo, "parked-timing"), timing.directory);
  assert.equal(fs.readdirSync(timing.directory).filter(name => name.endsWith(".exit.json")).length, 0);
  timing.report(child.pid, true);
  assert.match(lines.at(-1) ?? "", /selected=1 started=1 exited=0 active=1/);
});

test("a selection write failure removes its newly created timing directory", t => {
  const failure = new Error("synthetic selection write failure");
  const write = fs.writeFileSync;
  let directory: string | undefined;
  let directoryExisted = false;
  t.after(() => { if (directory) fs.rmSync(directory, { recursive: true, force: true }); });
  const writeFailure = t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
    if (typeof file === "string" && path.basename(file) === "selection.json" && path.basename(path.dirname(file)).startsWith("kherep-codex-worker-")) {
      directory = path.dirname(file);
      directoryExisted = fs.statSync(directory).isDirectory();
      throw failure;
    }
    write(file, data, options);
  });
  try {
    assert.throws(() => prepareWorkerTiming(process.cwd(), ["selected.test.mts"]), error => error === failure);
  } finally {
    writeFailure.mock.restore();
  }
  assert.ok(directoryExisted && directory, "the timing directory existed before the failed write");
  assert.equal(fs.existsSync(directory), false);
});
