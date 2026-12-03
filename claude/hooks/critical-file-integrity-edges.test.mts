#!/usr/bin/env node
// Issue #1116: critical-file-integrity.mts when its own restore cannot be proven and when the
// check itself fails. The hook runs as `node --import <edge preload> <hook>.mts` in a mkdtemp
// tree with CLAUDE_HOME, HOME and USERPROFILE inside it; the preload fails or skips exactly
// one fs call or stdout write, so no real disk or pipe has to break.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { edgePreload } from "./hook-edge-preload.fixture.mts";

const HOOK = path.join(import.meta.dirname, "critical-file-integrity.mts");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "critical-file-edges-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const PRELOAD = edgePreload(TMP);
const GOOD = "#!/usr/bin/env bash\n# fixture git hook\nexit 0\n";
const FILES = ["commit-msg", "post-checkout", "pre-push", "attribution-record.mts"];
// The live commit-msg, and its versioned source: no path contains the other.
const LIVE = ".claude/kherep/githooks/commit-msg";
const SOURCE = "kherep/claude/kherep/githooks/commit-msg";
let seq = 0;

interface Box { claude: string; githooks: string; workspace: string }

// Every critical file live and versioned with the same bytes; commit-msg then gets `live`.
function sandbox(live: string): Box {
  const root = path.join(TMP, `case-${++seq}`);
  const claude = path.join(root, "home", ".claude");
  const workspace = path.join(root, "ws");
  const box = { claude, githooks: path.join(claude, "kherep", "githooks"), workspace };
  const source = path.join(workspace, "kherep", "claude", "kherep", "githooks");
  fs.mkdirSync(path.join(workspace, "kherep", "claude", "hooks"), { recursive: true });
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(box.githooks, { recursive: true });
  for (const name of FILES) {
    fs.writeFileSync(path.join(source, name), GOOD);
    fs.writeFileSync(path.join(box.githooks, name), name === "commit-msg" ? live : GOOD);
  }
  return box;
}

// The reported lines after the header; [] when silent. The hook must always exit 0.
function lines(box: Box, env: Record<string, string | undefined> = {}, input?: string): string[] {
  const home = path.dirname(box.claude);
  const full: Record<string, string | undefined> = { ...process.env, CLAUDE_HOME: box.claude, HOME: home, USERPROFILE: home,
    KHEREP_WORKSPACE: box.workspace, ...env };
  for (const key of Object.keys(full)) if (full[key] === undefined) delete full[key];
  const run = spawnSync(process.execPath, ["--import", PRELOAD, HOOK], { encoding: "utf8", env: full, windowsHide: true,
    input: input ?? JSON.stringify({ hook_event_name: "SessionStart", cwd: box.workspace }) });
  assert.equal(run.status, 0, run.stderr);
  if (!run.stdout.trim()) return [];
  return String(JSON.parse(run.stdout).hookSpecificOutput.additionalContext).split("\n").slice(1).map((line) => line.replace(/^ {2}- /, ""));
}
const fsFault = (method: string, where: string, code?: string) => ({ KHEREP_EDGE_FS: JSON.stringify([{ method, path: where, code }]) });

test("a target that cannot be read after the copy is NOT restored, with the code", () => {
  const [line] = lines(sandbox(""), fsFault("readFileSync", LIVE, "EIO"));
  assert.match(String(line), /^kherep\/githooks\/commit-msg: 0 bytes .* -> NOT restored \(target unreadable after the copy \(EIO\)\)\. .+ IS OFF\.$/);
});

test("a copy that left the target empty or unchanged is measured and NOT restored", () => {
  const noCopy = fsFault("copyFileSync", SOURCE, "NOOP");
  const mismatch = /-> NOT restored \(the target does not match the versioned source after the copy\)\. .+ IS OFF\.$/;
  const [empty] = lines(sandbox(""), noCopy);
  assert.match(String(empty), /^kherep\/githooks\/commit-msg: 0 bytes /);
  assert.match(String(empty), mismatch);
  const swappedBox = sandbox("#!/usr/bin/env bash\n# swapped\nexit 0\n");
  const [swapped] = lines(swappedBox, noCopy);
  assert.match(String(swapped), /^kherep\/githooks\/commit-msg: content differs from source /);
  assert.match(String(swapped), mismatch);
  assert.equal(fs.readFileSync(path.join(swappedBox.githooks, "commit-msg"), "utf8"), "#!/usr/bin/env bash\n# swapped\nexit 0\n");
});

test("a stat that fails without a code is UNCHECKED (unknown)", () => {
  assert.deepEqual(lines(sandbox(GOOD), fsFault("statSync", LIVE)),
    ["kherep/githooks/commit-msg: UNCHECKED - stat failed (unknown). Neither proven healthy nor proven broken."]);
});

test("a check that fails while reporting names a code, else a class name, else unknown", () => {
  const failed = (fault: object) => lines(sandbox(""), { KHEREP_EDGE_STDOUT: JSON.stringify(fault) });
  assert.deepEqual(failed({ times: 1, code: "EPIPE" }), ["the critical-file check itself failed (EPIPE); nothing was verified"]);
  assert.deepEqual(failed({ times: 1, code: "not a code", name: "TypeError" }), ["the critical-file check itself failed (TypeError); nothing was verified"]);
  assert.deepEqual(failed({ times: 1, name: "not a class" }), ["the critical-file check itself failed (unknown); nothing was verified"]);
  assert.deepEqual(failed({ times: 1 }), ["the critical-file check itself failed (unknown); nothing was verified"]);
  // The report of the failure failing as well still ends the session start cleanly.
  assert.deepEqual(failed({ times: 2, code: "EPIPE" }), []);
});

test("stdin that is empty, no JSON or JSON null still checks the home under <HOME>/.claude", () => {
  for (const input of ["", "not json", "null"]) {
    const box = sandbox("");
    const [line] = lines(box, { CLAUDE_HOME: undefined }, input);
    assert.match(String(line), /^kherep\/githooks\/commit-msg: 0 bytes .* -> RESTORED from the repo/, input);
  }
});
