#!/usr/bin/env node
// Issue #1116: smoke-test-nudge.mts at the edges of its refresh. The hook runs as
// `node --import <edge preload> smoke-test-nudge.mts` in a mkdtemp home with HOME and
// USERPROFILE inside it; the preload records every spawn instead of starting it, so no
// smoke test ever runs. The interpreter choice for Windows is exercised on every platform
// through the preload's process.platform.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { edgePreload } from "./hook-edge-preload.fixture.mts";

const HOOK = path.join(import.meta.dirname, "smoke-test-nudge.mts");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "smoke-nudge-edges-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const PRELOAD = edgePreload(TMP);
// The scope helper matches a path segment named exactly Work.
const WORKSPACE = path.join(TMP, "ws", "Work");
fs.mkdirSync(path.join(WORKSPACE, "kherep", "bootstrap"), { recursive: true });
fs.mkdirSync(path.join(WORKSPACE, "kherep", "claude", "hooks"), { recursive: true });
fs.writeFileSync(path.join(WORKSPACE, "kherep", "bootstrap", "smoke-test.sh"), "exit 0\n", "utf8");
const FAILED = "SMOKE-FINDING one\nSMOKE FAIL\n";
let seq = 0;

interface Box { home: string; cache: string; spawns: string }

function box(report: string | null, ageHours = 1): Box {
  const root = path.join(TMP, `case-${++seq}`);
  const home = path.join(root, ".claude");
  const cache = path.join(home, ".cache", "smoke-test");
  fs.mkdirSync(cache, { recursive: true });
  if (report !== null) {
    const file = path.join(cache, "last-report.txt");
    fs.writeFileSync(file, report, "utf8");
    const when = new Date(Date.now() - ageHours * 3_600_000);
    fs.utimesSync(file, when, when);
  }
  return { home, cache, spawns: path.join(root, "spawns.jsonl") };
}

// The context the hook emitted ("" when silent) and the spawns it asked for.
function run(b: Box, env: Record<string, string | undefined> = {}, input = JSON.stringify({ cwd: WORKSPACE })) {
  const root = path.dirname(b.home);
  const full: Record<string, string | undefined> = { SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
    CLAUDE_HOME: b.home, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
    KHEREP_WORKSPACE: WORKSPACE, KHEREP_SMOKE_AUTOREFRESH: "1", KHEREP_BASH: process.execPath, KHEREP_EDGE_SPAWN: b.spawns, ...env };
  for (const key of Object.keys(full)) if (full[key] === undefined) delete full[key];
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", PRELOAD, HOOK],
    { input, encoding: "utf8", env: full, windowsHide: true, timeout: 10_000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  const context = r.stdout.trim() ? String(JSON.parse(r.stdout).hookSpecificOutput.additionalContext) : "";
  const spawned = fs.existsSync(b.spawns) ? fs.readFileSync(b.spawns, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : [];
  return { context, spawned };
}

const STARTED = /started in the background/;
const lock = (b: Box) => path.join(b.cache, "refresh.pid");

test("a junk lock that cannot be removed still lets the refresh start and take the lock over", () => {
  const b = box(null);
  fs.writeFileSync(lock(b), "not-a-pid", "utf8");
  const { context, spawned } = run(b, { KHEREP_EDGE_FS: JSON.stringify([{ method: "rmSync", path: "refresh.pid", code: "EBUSY" }]) });
  assert.match(context, STARTED);
  assert.equal(spawned.length, 1);
  assert.equal(fs.readFileSync(lock(b), "utf8"), "4194304");
});

test("an unreadable lock mtime leaves the verdict to the liveness probe", () => {
  const b = box(null);
  fs.writeFileSync(lock(b), String(process.pid), "utf8");
  const { context, spawned } = run(b, { KHEREP_EDGE_FS: JSON.stringify([{ method: "statSync", path: "refresh.pid", code: "EACCES" }]) });
  assert.match(context, /Run `bash kherep\/bootstrap\/smoke-test.sh`/);
  assert.deepEqual(spawned, []);
});

test("a lock whose process belongs to another user (EPERM) is a live run; ESRCH is not", () => {
  const live = box(null);
  fs.writeFileSync(lock(live), "4242", "utf8");
  assert.deepEqual(run(live, { KHEREP_EDGE_KILL: "EPERM" }).spawned, []);
  const dead = box(null);
  fs.writeFileSync(lock(dead), "4242", "utf8");
  assert.equal(run(dead, { KHEREP_EDGE_KILL: "ESRCH" }).spawned.length, 1);
});

test("the interpreter: KHEREP_BASH, else bash off Windows, else Git Bash, else bash", () => {
  const script = path.join(WORKSPACE, "kherep", "bootstrap", "smoke-test.sh").replace(/\\/g, "/");
  assert.deepEqual(run(box(null)).spawned, [[process.execPath, script]]);
  assert.deepEqual(run(box(null), { KHEREP_BASH: undefined, KHEREP_EDGE_PLATFORM: "linux" }).spawned, [["bash", script]]);
  // Windows: the Program Files candidates fail their probe, the per-user install answers.
  const local = path.join(TMP, "localappdata");
  const gitBash = path.join(local, "Programs", "Git", "bin", "bash.exe");
  fs.mkdirSync(path.dirname(gitBash), { recursive: true });
  fs.writeFileSync(gitBash, "", "utf8");
  const programFiles = JSON.stringify([{ method: "existsSync", path: "Program Files", code: "EACCES" }]);
  assert.deepEqual(run(box(null), { KHEREP_BASH: undefined, KHEREP_EDGE_PLATFORM: "win32", LOCALAPPDATA: local, KHEREP_EDGE_FS: programFiles }).spawned,
    [[`${local.replace(/\\/g, "/")}/Programs/Git/bin/bash.exe`, script]]);
  // No candidate at all: the bare name on PATH.
  const none = JSON.stringify([{ method: "existsSync", path: "Program Files", code: "NOOP" }]);
  assert.deepEqual(run(box(null), { KHEREP_BASH: undefined, KHEREP_EDGE_PLATFORM: "win32", LOCALAPPDATA: undefined, KHEREP_EDGE_FS: none }).spawned,
    [["bash", script]]);
});

test("a spawn that throws is no started run, and no lock is written", () => {
  const b = box(null);
  const { context } = run(b, { KHEREP_EDGE_SPAWN: "throw" });
  assert.match(context, /no report has ever been written/);
  assert.doesNotMatch(context, STARTED);
  assert.equal(fs.existsSync(lock(b)), false);
});

test("a missing interpreter leaves the manual hint and writes no refresh lock", () => {
  const b = box(null);
  const { context } = run(b, { KHEREP_BASH: path.join(path.dirname(b.home), "missing-bash.exe"), KHEREP_EDGE_SPAWN: undefined });
  assert.deepEqual({
    manual: /Run `bash kherep\/bootstrap\/smoke-test\.sh`/.test(context),
    started: STARTED.test(context),
    lock: fs.existsSync(lock(b)) ? fs.readFileSync(lock(b), "utf8") : undefined,
  }, { manual: true, started: false, lock: undefined });
});

test("a spawn event with an invalid PID leaves the manual hint and writes no refresh lock", () => {
  const b = box(null);
  const { context, spawned } = run(b, { KHEREP_EDGE_SPAWN_PID: "-1" });
  assert.match(context, /Run `bash kherep\/bootstrap\/smoke-test\.sh`/);
  assert.doesNotMatch(context, STARTED);
  assert.equal(spawned.length, 1);
  assert.equal(fs.existsSync(lock(b)), false);
});

test("a lock that cannot be written does not undo the started run", () => {
  const b = box(null);
  const { context, spawned } = run(b, { KHEREP_EDGE_FS: JSON.stringify([{ method: "writeFileSync", path: "refresh.pid", code: "EROFS" }]) });
  assert.match(context, STARTED);
  assert.equal(spawned.length, 1);
  assert.equal(fs.existsSync(lock(b)), false);
});

test("a report that cannot be read stays silent and starts nothing", () => {
  const b = box(null);
  fs.mkdirSync(path.join(b.cache, "last-report.txt"));
  assert.deepEqual(run(b), { context: "", spawned: [] });
});

test("a stale failing report lists twelve findings, counts the rest and gives its age in days", () => {
  const findings = Array.from({ length: 14 }, (_, i) => `SMOKE-FINDING finding ${i + 1}`).join("\n");
  const { context, spawned } = run(box(`${findings}\nSMOKE FAIL\n`, 72));
  assert.match(context, /the last run \(3d ago, STALE\) FAILED with 14 failing assertion\(s\):/);
  assert.match(context, /- finding 12\n {2}\.\.\. and 2 more/);
  assert.doesNotMatch(context, /finding 13/);
  assert.match(context, STARTED);
  assert.equal(spawned.length, 1);
});

test("a stale FAIL without findings is UNKNOWN and STALE, and starts a refresh", () => {
  const { context, spawned } = run(box("PASS only\nSMOKE FAIL\n", 30));
  assert.match(context, /\(30h ago, STALE\) FAILED but the report carries no SMOKE-FINDING line/);
  assert.match(context, STARTED);
  assert.equal(spawned.length, 1);
});

test("a fresh failing report names its age without STALE and starts nothing", () => {
  const { context, spawned } = run(box(FAILED, 2));
  assert.match(context, /the last run \(2h ago\) FAILED with 1 failing assertion\(s\)/);
  assert.deepEqual(spawned, []);
});

test("a failing stdout never breaks the session start", () => {
  const b = box(FAILED, 2);
  const r = run(b, { KHEREP_EDGE_STDOUT: JSON.stringify({ times: 1, code: "EPIPE" }) });
  assert.equal(r.context, "");
});

test("empty stdin and no CLAUDE_HOME: the home is <HOME>/.claude, and a checkout without the script starts nothing", () => {
  const bare = path.join(TMP, "bare", "Work");
  fs.mkdirSync(path.join(bare, "kherep", "claude", "hooks"), { recursive: true });
  const b = box(null);
  const { context, spawned } = run(b, { CLAUDE_HOME: undefined, KHEREP_WORKSPACE: bare }, "");
  assert.match(context, /no report has ever been written.*Run `bash/);
  assert.deepEqual(spawned, []);
  // The report under <HOME>/.claude is the one read: a fresh pass there is silent.
  fs.writeFileSync(path.join(b.cache, "last-report.txt"), "SMOKE PASS (win mac)\n", "utf8");
  assert.equal(run(b, { CLAUDE_HOME: undefined, KHEREP_WORKSPACE: bare }, "").context, "");
});
