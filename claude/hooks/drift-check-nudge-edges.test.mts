#!/usr/bin/env node
// Issue #1116: drift-check-nudge.mts at the edges of its refresh. The hook runs as
// `node --import <edge preload> drift-check-nudge.mts` in a mkdtemp home with HOME and
// USERPROFILE inside it; the preload records every spawn instead of starting it, so no
// drift check ever runs. The interpreter choice for Windows is exercised on every platform
// through the preload's process.platform.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { edgePreload } from "./hook-edge-preload.fixture.mts";

const HOOK = path.join(import.meta.dirname, "drift-check-nudge.mts");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "drift-nudge-edges-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const PRELOAD = edgePreload(TMP);
// The scope helper matches a path segment named exactly Work.
const WORKSPACE = path.join(TMP, "ws", "Work");
fs.mkdirSync(path.join(WORKSPACE, "kherep", "bootstrap"), { recursive: true });
fs.mkdirSync(path.join(WORKSPACE, "kherep", "claude", "hooks"), { recursive: true });
fs.writeFileSync(path.join(WORKSPACE, "kherep", "bootstrap", "drift-check.sh"), "exit 0\n", "utf8");
const SCRIPT = path.join(WORKSPACE, "kherep", "bootstrap", "drift-check.sh").replace(/\\/g, "/");
let seq = 0;

interface Box { home: string; cache: string; spawns: string }

// A home whose cache directory exists only when there is a report.
function box(report: string | null, ageHours = 1): Box {
  const root = path.join(TMP, `case-${++seq}`);
  const home = path.join(root, ".claude");
  const cache = path.join(home, ".cache", "drift-check");
  fs.mkdirSync(report === null ? home : cache, { recursive: true });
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
    KHEREP_WORKSPACE: WORKSPACE, KHEREP_DRIFT_AUTOREFRESH: "1", KHEREP_BASH: process.execPath, KHEREP_EDGE_SPAWN: b.spawns, ...env };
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

const STARTED = /A refresh was started in the background/;
const RUN_HINT = /Run `bash kherep\/bootstrap\/drift-check.sh`/;

test("no cache directory at all: no run in flight, the refresh starts", () => {
  const { context, spawned } = run(box(null));
  assert.match(context, /no report has ever been written/);
  assert.match(context, STARTED);
  assert.deepEqual(spawned, [[process.execPath, SCRIPT]]);
});

test("a staging file whose stat fails is not taken as a run in flight", () => {
  const b = box("partial\n");
  fs.writeFileSync(path.join(b.cache, ".last-report.abc123"), "", "utf8");
  const { context, spawned } = run(b, { KHEREP_EDGE_FS: JSON.stringify([{ method: "statSync", path: ".last-report.abc123", code: "EACCES" }]) });
  assert.match(context, /is incomplete because it has no valid terminal PASS or FOUND DRIFT marker/);
  assert.equal(spawned.length, 1);
});

test("the interpreter: bash off Windows, else Git Bash, else bash", () => {
  assert.deepEqual(run(box(null), { KHEREP_BASH: undefined, KHEREP_EDGE_PLATFORM: "linux" }).spawned, [["bash", SCRIPT]]);
  // Windows: the Program Files candidates fail their probe, the per-user install answers.
  const local = path.join(TMP, "localappdata");
  fs.mkdirSync(path.join(local, "Programs", "Git", "bin"), { recursive: true });
  fs.writeFileSync(path.join(local, "Programs", "Git", "bin", "bash.exe"), "", "utf8");
  const programFiles = JSON.stringify([{ method: "existsSync", path: "Program Files", code: "EACCES" }]);
  assert.deepEqual(run(box(null), { KHEREP_BASH: undefined, KHEREP_EDGE_PLATFORM: "win32", LOCALAPPDATA: local, KHEREP_EDGE_FS: programFiles }).spawned,
    [[`${local.replace(/\\/g, "/")}/Programs/Git/bin/bash.exe`, SCRIPT]]);
  const none = JSON.stringify([{ method: "existsSync", path: "Program Files", code: "NOOP" }]);
  assert.deepEqual(run(box(null), { KHEREP_BASH: undefined, KHEREP_EDGE_PLATFORM: "win32", LOCALAPPDATA: undefined, KHEREP_EDGE_FS: none }).spawned,
    [["bash", SCRIPT]]);
});

test("a spawn that throws is no started refresh", () => {
  const { context } = run(box(null), { KHEREP_EDGE_SPAWN: "throw" });
  assert.match(context, RUN_HINT);
  assert.doesNotMatch(context, STARTED);
});

test("a missing interpreter leaves the manual hint and no started refresh", () => {
  const b = box(null);
  const { context } = run(b, { KHEREP_BASH: path.join(path.dirname(b.home), "missing-bash.exe"), KHEREP_EDGE_SPAWN: undefined });
  assert.deepEqual({ manual: RUN_HINT.test(context), started: STARTED.test(context) }, { manual: true, started: false });
});

test("a spawn event with an invalid PID leaves the manual hint and no started refresh", () => {
  const { context, spawned } = run(box(null), { KHEREP_EDGE_SPAWN_PID: "-1" });
  assert.match(context, RUN_HINT);
  assert.doesNotMatch(context, STARTED);
  assert.equal(spawned.length, 1);
});

test("a report that cannot be read stays silent and starts nothing", () => {
  const b = box("x");
  fs.rmSync(path.join(b.cache, "last-report.txt"));
  fs.mkdirSync(path.join(b.cache, "last-report.txt"));
  assert.deepEqual(run(b), { context: "", spawned: [] });
});

test("a stale report lists twelve findings, counts the rest and gives its age in days", () => {
  const findings = Array.from({ length: 13 }, (_, i) => `DRIFT hooks/file-${i + 1}.mts`).join("\n");
  const { context, spawned } = run(box(`${findings}\nDRIFT-CHECK FOUND DRIFT (see above)\n`, 72));
  assert.match(context, /the last run \(3d ago, STALE\) found 13 unreconciled file\(s\)/);
  assert.match(context, /- DRIFT hooks\/file-12\.mts\n {2}\.\.\. and 1 more/);
  assert.match(context, STARTED);
  assert.equal(spawned.length, 1);
});

test("a fresh report with findings names its age without STALE and starts nothing", () => {
  const { context, spawned } = run(box("MISSING-LIVE hooks/x.mts\nDRIFT-CHECK FOUND DRIFT (see above)\n", 2));
  assert.match(context, /the last run \(2h ago\) found 1 unreconciled file\(s\)/);
  assert.match(context, RUN_HINT);
  assert.deepEqual(spawned, []);
});

test("a failing stdout never breaks the session start", () => {
  const r = run(box("DRIFT x\nDRIFT-CHECK FOUND DRIFT (see above)\n", 2), { KHEREP_EDGE_STDOUT: JSON.stringify({ times: 1, code: "EPIPE" }) });
  assert.equal(r.context, "");
});

test("empty stdin and no CLAUDE_HOME: the home is <HOME>/.claude, and a checkout without the script starts nothing", () => {
  const bare = path.join(TMP, "bare", "Work");
  fs.mkdirSync(path.join(bare, "kherep", "claude", "hooks"), { recursive: true });
  const b = box(null);
  const { context, spawned } = run(b, { CLAUDE_HOME: undefined, KHEREP_WORKSPACE: bare }, "");
  assert.match(context, /no report has ever been written.*Run `bash/s);
  assert.deepEqual(spawned, []);
  fs.mkdirSync(b.cache, { recursive: true });
  fs.writeFileSync(path.join(b.cache, "last-report.txt"), "DRIFT-CHECK PASS (repo == live)\n", "utf8");
  assert.equal(run(b, { CLAUDE_HOME: undefined, KHEREP_WORKSPACE: bare }, "").context, "");
});
