#!/usr/bin/env node
// Issue #1116: usage-record.mts at its edges. record() runs in process with an explicit mkdtemp
// home and a fault in exactly one fs call; deliverToast reaches its notifier through a spawn
// replaced in this process, so no notification is ever shown. The CLI paths run as children.
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

import { WEEK_SECONDS, windowKey } from "./lib/usage-window.mts";
import { deliverToast, parseArgs, record, toastArgs } from "./usage-record.mts";

const SCRIPT = path.join(import.meta.dirname, "usage-record.mts");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usage-record-edges-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const RESETS = 1738857600;
const NOW = String(Math.round((RESETS - WEEK_SECONDS + WEEK_SECONDS * 0.2) * 1000));
const KEY = windowKey(RESETS);
let seq = 0;

function setup() {
  const home = path.join(TMP, `home-${++seq}`);
  const dir = path.join(home, ".cache", "usage-watch");
  const log = path.join(home, "toasts.log");
  const env = { KHEREP_USAGE_TOAST_LOG: log };
  const args = { used: "55", resetsAt: String(RESETS), home, now: NOW };
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  const toasts = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
  return { home, dir, env, args, state, toasts };
}

// Runs fn with child_process.spawn replaced, also for the named import in usage-record.mts.
function withSpawn<T>(fn: (calls: unknown[][]) => T): T {
  const calls: unknown[][] = [];
  const real = childProcess.spawn;
  const fake = (...args: unknown[]) => {
    calls.push(args);
    // A notifier that cannot start reports it through "error"; the handler must swallow it.
    return { on: (event: string, handler: (error: Error) => void) => { calls.push(["on", event]); handler(new Error("spawn ENOENT")); },
      unref: () => { calls.push(["unref"]); } };
  };
  (childProcess as { spawn: unknown }).spawn = fake;
  syncBuiltinESMExports();
  try {
    return fn(calls);
  } finally {
    childProcess.spawn = real;
    syncBuiltinESMExports();
  }
}

test("a flag without a value is ignored", () => {
  assert.deepEqual(parseArgs(["--used", "55", "--resets-at"]), { used: "55" });
});

test("the Windows notifier is the System32 PowerShell when present, started detached", () => {
  const root = path.join(TMP, "windows");
  const ps = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  fs.mkdirSync(path.dirname(ps), { recursive: true });
  fs.writeFileSync(ps, "", "utf8");
  withSpawn((calls) => {
    assert.equal(deliverToast({ title: "t", body: "b" }, { SystemRoot: root }, "win32"), "sent");
    assert.deepEqual(calls, [[ps, toastArgs("t", "b"), { detached: true, stdio: "ignore", windowsHide: true }], ["on", "error"], ["unref"]]);
  });
  withSpawn((calls) => {
    assert.equal(deliverToast({ title: "t", body: "b" }, {}, "darwin"), "sent");
    assert.equal(calls[0][0], "osascript");
    // Without SystemRoot the default C:\Windows path is probed; either way a powershell.exe starts.
    assert.equal(deliverToast({ title: "t", body: "b" }, {}, "win32"), "sent");
    assert.match(String(calls[3][0]), /powershell\.exe$/);
  });
});

test("a toast that fails to deliver releases its marker and leaves the condition armed", () => {
  const t = setup();
  fs.mkdirSync(t.env.KHEREP_USAGE_TOAST_LOG, { recursive: true });
  const r = record(t.args, t.env, "linux");
  assert.match(r.out, /toast=none\n$/);
  assert.deepEqual(t.state().notified, {});
  assert.deepEqual(fs.readdirSync(t.dir).filter((n) => n.startsWith("toast-")), []);
});

test("a marker another recorder holds counts as notified at its mtime, or now without one", (t) => {
  const s = setup();
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(path.join(s.dir, `toast-${KEY}-threshold`), "", "utf8");
  const when = new Date("2026-02-01T10:00:00.000Z");
  fs.utimesSync(path.join(s.dir, `toast-${KEY}-threshold`), when, when);
  const realStat = fs.statSync;
  t.mock.method(fs, "statSync", (p: fs.PathLike, ...rest: unknown[]) => {
    if (String(p).endsWith(`toast-${KEY}-pace`)) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return Reflect.apply(realStat, fs, [p, ...rest]);
  });
  fs.writeFileSync(path.join(s.dir, `toast-${KEY}-pace`), "", "utf8");
  const before = Date.now();
  record(s.args, s.env, "linux");
  const notified = s.state().notified;
  assert.equal(notified.threshold, when.toISOString());
  assert.ok(Date.parse(notified.pace) >= before - 1000);
  assert.deepEqual(s.toasts(), []);
});

test("a marker that cannot be created skips the toast without claiming it", (t) => {
  const s = setup();
  const realOpen = fs.openSync;
  t.mock.method(fs, "openSync", (p: fs.PathLike, ...rest: unknown[]) => {
    if (String(p).includes("toast-")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return Reflect.apply(realOpen, fs, [p, ...rest]);
  });
  assert.match(record(s.args, s.env, "linux").out, /toast=none\n$/);
  assert.deepEqual(s.state().notified, {});
  assert.deepEqual(s.toasts(), []);
});

test("a rename refused with EPERM or EBUSY falls back to a direct write; any other error throws", (t) => {
  for (const code of ["EPERM", "EBUSY"]) {
    const s = setup();
    const rename = t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error(code), { code }); });
    record(s.args, s.env, "linux");
    rename.mock.restore();
    assert.equal(s.state().used_percentage, 55);
    assert.equal(fs.readFileSync(path.join(s.dir, "last-input"), "utf8"), `55|${RESETS}\n`);
    assert.deepEqual(fs.readdirSync(s.dir).filter((n) => n.endsWith(".tmp")), []);
  }
  const s = setup();
  const rename = t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("EXDEV"), { code: "EXDEV" }); });
  assert.throws(() => record(s.args, s.env, "linux"), { code: "EXDEV" });
  rename.mock.restore();
  assert.deepEqual(fs.readdirSync(s.dir).filter((n) => n.endsWith(".tmp")), []);
});

test("old markers that cannot be listed do not stop a new window", (t) => {
  const s = setup();
  t.mock.method(fs, "readdirSync", () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); });
  assert.match(record(s.args, s.env, "linux").out, /toast=threshold,pace\n$/);
});

test("without --home and --now the home is CLAUDE_HOME and the time is now", () => {
  const s = setup();
  const r = record({ used: "10", resetsAt: String(Math.round(Date.now() / 1000) + 3600) }, { ...s.env, CLAUDE_HOME: s.home }, "linux");
  assert.match(r.out, /^usage-record: used 10% /);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, "state.json"), "utf8")).used_percentage, 10);
});

// The CLI as a child with HOME and USERPROFILE in the mkdtemp tree and no CLAUDE_HOME.
function cli(args: string[], home: string) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home, KHEREP_USAGE_TOAST: "0" };
  delete env.CLAUDE_HOME;
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], { encoding: "utf8", env });
}
const WINDOW = ["--used", "55", "--resets-at", String(RESETS), "--now", NOW];

test("the CLI reports a failure on one stderr line and exits 0; imported it runs nothing", () => {
  const file = path.join(TMP, "a-file");
  fs.writeFileSync(file, "", "utf8");
  const r = cli([SCRIPT, ...WINDOW, "--home", file], TMP);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^usage-record: \S.*\n$/);
  // An entry path that does not exist is no main module either.
  const imported = cli(["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});`, path.join(TMP, "no-such-entry")], TMP);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout + imported.stderr, "");
});

test("the CLI without --home and CLAUDE_HOME writes under <HOME>/.claude, also started through a link", (t) => {
  const home = path.join(TMP, `cli-home-${++seq}`);
  fs.mkdirSync(home);
  const r = cli([SCRIPT, ...WINDOW], home);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^usage-record: used 55% /);
  assert.equal(fs.existsSync(path.join(home, ".claude", ".cache", "usage-watch", "state.json")), true);
  const link = path.join(TMP, "linked-usage-record.mts");
  try {
    fs.symlinkSync(SCRIPT, link);
  } catch (error) {
    t.skip(`file symlink unavailable: ${(error as NodeJS.ErrnoException).code}`);
    return;
  }
  const linked = cli([link, ...WINDOW], home);
  assert.equal(linked.status, 0, linked.stderr);
  assert.match(linked.stdout, /^usage-record: used 55% /);
});
