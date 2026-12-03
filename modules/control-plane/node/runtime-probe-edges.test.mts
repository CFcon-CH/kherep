import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import test from "node:test";

import { probeRuntime, spawnProbe, type ProbeRun, type ProbeSpawnOptions } from "./runtime-probe.mts";

interface Recorded { file: string; args: string[]; options: ProbeSpawnOptions }
function fake(result: Partial<ProbeRun>) {
  const calls: Recorded[] = [];
  const run = async (file: string, args: string[], options: ProbeSpawnOptions): Promise<ProbeRun> => {
    calls.push({ file, args, options });
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...result };
  };
  return { calls, run };
}

// A child process stand-in: the test decides which events it emits and when.
function child(pid: number | undefined) {
  return Object.assign(new EventEmitter(), { pid, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
}
const started = (value: ReturnType<typeof child>) => spawnProbe("linux", (() => value) as never);

// The probe prompt is not cmd.exe-safe text, so a Windows .cmd shim is refused before any run.
test("a Windows .cmd Claude shim is refused with the reason, for the probe text and for an unsafe path", async () => {
  const shim = fake({});
  assert.deepEqual(await probeRuntime("claude", { findClaude: () => "C:\\Tools\\claude.cmd", platform: "win32",
    comSpec: "C:\\Windows\\System32\\cmd.exe", run: shim.run, cwd: "C:\\probe" }), { ok: false, cause: "error",
    detail: "claude is a .cmd shim, and cmd.exe cannot pass this text safely; install the native claude executable" });
  assert.deepEqual(await probeRuntime("claude", { findClaude: () => "C:\\Tools\\100%\\claude.cmd", platform: "win32", run: shim.run }),
    { ok: false, cause: "error", detail: "claude path is not safe for cmd.exe" });
  assert.equal(shim.calls.length, 0);
});

test("a Claude result without text reports the raw output, and a non-JSON line is skipped", async () => {
  const stdout = `${JSON.stringify({ type: "result", is_error: true, result: 7 })}\n`;
  const numeric = await probeRuntime("claude", { findClaude: () => "/opt/bin/claude", platform: "linux", run: fake({ code: 1, stdout }).run });
  assert.deepEqual(numeric, { ok: false, cause: "error", detail: stdout.trim() });
  const garbage = await probeRuntime("claude", { findClaude: () => "/opt/bin/claude", platform: "linux",
    run: fake({ code: 0, stdout: "[1]\nnot json\n", stderr: "Not logged in" }).run });
  assert.deepEqual(garbage, { ok: false, cause: "sign-in", detail: "Not logged in" });
});

test("a Codex .cmd shim without its npm launcher is refused before any run", async () => {
  const refused = fake({});
  const out = await probeRuntime("codex", { findCodex: () => "C:\\synthetic-missing\\codex.cmd", platform: "win32", run: refused.run,
    mcpOverrides: async () => [] });
  assert.equal(out.ok, false);
  assert.equal(out.ok === false && out.cause, "error");
  assert.match(out.ok === false ? out.detail : "", /codex is a \.cmd shim without the npm launcher/);
  assert.equal(refused.calls.length, 0);
});

test("without explicit overrides a Codex probe asks the MCP helper, which finds no codex and adds none", async () => {
  const found = ["/opt/bin/codex", null];
  const runs = fake({ stdout: `${JSON.stringify({ type: "turn.completed" })}\n` });
  const out = await probeRuntime("codex", { findCodex: () => found.shift() ?? null, platform: "linux", run: runs.run, cwd: "/tmp/probe",
    signal: () => {}, onUnconfirmedShutdown: () => {} });
  assert.deepEqual(out, { ok: true });
  assert.equal(found.length, 0, "the helper looked for codex itself");
  assert.equal(runs.calls[0]?.args.some(arg => arg.startsWith("mcp_servers.")), false);
});

test("a Codex failure names the last error event, skips scalar lines, and falls back to the exit code", async () => {
  const deps = { findCodex: () => "/opt/bin/codex", platform: "linux" as const, mcpOverrides: async () => [] };
  const stdout = ["5", "\"text\"", "null", JSON.stringify({ type: "error", message: "first failure" }),
    JSON.stringify({ type: "turn.failed", error: { message: "quota exhausted" } }), JSON.stringify({ type: "turn.failed", error: {} })].join("\n");
  assert.deepEqual(await probeRuntime("codex", { ...deps, run: fake({ code: 1, stdout }).run }),
    { ok: false, cause: "error", detail: "quota exhausted" });
  assert.deepEqual(await probeRuntime("codex", { ...deps, run: fake({ code: 0, stdout: "{}\n" }).run }),
    { ok: false, cause: "error", detail: "codex exited with 0" });
  assert.deepEqual(await probeRuntime("codex", { ...deps, run: fake({ code: null, stdout: "" }).run }),
    { ok: false, cause: "error", detail: "codex exited with null" });
});

test("a missing CLI is reported without starting anything under the default runner and directory", async () => {
  assert.deepEqual(await probeRuntime("claude", { findClaude: () => null }),
    { ok: false, cause: "error", detail: "claude is not installed on this node" });
  assert.deepEqual(await probeRuntime("codex", { findCodex: () => null, spawn: (() => { throw new Error("no spawn"); }) as never }),
    { ok: false, cause: "error", detail: "codex is not installed on this node" });
});

test("spawnProbe settles once both exit and close arrived, in either order, with output and the exit code", async () => {
  for (const order of [["exit", "close"], ["close", "exit"]]) {
    const proc = child(4567);
    const pending = started(proc)("synthetic", [], { cwd: os.tmpdir(), timeoutMs: 10_000, input: "prompt" });
    proc.stdout.write("out");
    proc.stderr.write("err");
    setImmediate(() => {
      for (const name of order) proc.emit(name, name === "exit" ? 3 : 4);
    });
    assert.deepEqual(await pending, { code: 3, stdout: "out", stderr: "err", timedOut: false }, order.join(" then "));
  }
});

test("spawnProbe settles a process that never started from its error, and ignores an error of a started one", async () => {
  const missing = child(undefined);
  const pending = started(missing)("missing-probe", [], { cwd: os.tmpdir(), timeoutMs: 10_000 });
  setImmediate(() => missing.emit("error", new Error("spawn missing-probe ENOENT")));
  assert.deepEqual(await pending, { code: null, stdout: "", stderr: "spawn missing-probe ENOENT", timedOut: false });
  const running = child(4567);
  const later = started(running)("probe", [], { cwd: os.tmpdir(), timeoutMs: 10_000 });
  setImmediate(() => { running.emit("error", new Error("late")); running.emit("exit", 0); running.emit("close", 0); });
  assert.deepEqual(await later, { code: 0, stdout: "", stderr: "late", timedOut: false });
});

test("a POSIX probe that exited without closing its output is settled after the shutdown wait and reported unconfirmed", async () => {
  const proc = child(4567);
  let unconfirmed = 0;
  const sent: NodeJS.Signals[] = [];
  const pending = started(proc)("probe", [], { cwd: os.tmpdir(), timeoutMs: 5, signal: (_pid, value) => { sent.push(value); },
    onUnconfirmedShutdown: () => { unconfirmed++; } });
  proc.emit("exit", 0);
  const out = await pending;
  assert.equal(out.timedOut, true);
  assert.equal(out.code, 0);
  assert.equal(unconfirmed, 1);
  assert.deepEqual(sent, [], "an exited child gets no signal");
});
