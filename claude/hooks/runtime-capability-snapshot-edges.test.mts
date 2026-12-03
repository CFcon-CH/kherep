#!/usr/bin/env node
// Issue #1116: runtime-capability-snapshot.mts on a home with nothing installed, on install
// records without dates or versions, without git, and on inputs it must fail open on. The hook
// runs as a child in a mkdtemp home: CLAUDE_HOME, HOME and USERPROFILE stay inside it, and a
// case that unsets one of them points the others there.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const HOOK = path.join(import.meta.dirname, "runtime-capability-snapshot.mts");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capability-edges-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const CWD = "D:\\Work\\kherep";
let seq = 0;

function home(files: Record<string, unknown> = {}): string {
  const root = path.join(TMP, `case-${++seq}`);
  for (const [rel, value] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), typeof value === "string" ? value : JSON.stringify(value), "utf8");
  }
  fs.mkdirSync(root, { recursive: true });
  return root;
}

// The snapshot lines, or [] when the hook stayed silent; it must always exit 0.
function snapshot(root: string, env: Record<string, string | undefined> = {}, input = JSON.stringify({ cwd: CWD })): string[] {
  const full: Record<string, string | undefined> = { ...process.env, USERPROFILE: root, HOME: root, CLAUDE_HOME: path.join(root, ".claude"),
    KHEREP_WORKSPACE: "D:\\Work", ...env };
  for (const key of Object.keys(full)) if (full[key] === undefined) delete full[key];
  const r = spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", cwd: root, env: full, windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? String(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).split("\n") : [];
}
const line = (lines: string[], prefix: string) => lines.find((l) => l.startsWith(prefix)) ?? "";

test("a home with nothing installed says so line by line", () => {
  const lines = snapshot(home());
  assert.equal(line(lines, "Enabled+installed plugins"), "Enabled+installed plugins (0): none detected");
  assert.equal(line(lines, "Enabled but missing"), "Enabled but missing (0): none");
  assert.equal(line(lines, "Installed but disabled"), "Installed but disabled (0): none");
  assert.match(line(lines, "Configured MCP names"), /^Configured MCP names \(0; .*\): none detected$/);
  assert.equal(line(lines, "Local inference contract"), "Local inference contract: UNKNOWN (config not installed)");
});

test("the newest install record wins by lastUpdated, else installedAt; a missing version is unknown", () => {
  const root = home({
    ".claude/settings.json": { enabledPlugins: { "a@m": true, "b@m": true, "c@m": true, "d@m": true, "e@m": true } },
    ".claude/plugins/installed_plugins.json": { plugins: {
      "a@m": [{ version: "1.0.0", installedAt: "2026-01-01" }, { version: "1.2.0", lastUpdated: "2026-03-01" }, { version: "0.9.0" }],
      "b@m": [{ installedAt: "2026-02-01" }],
      "c@m": [],
      "d@m": [{ version: "0.1.0" }, { version: "0.2.0", installedAt: "2026-01-01" }],
      "e@m": [{ version: "0.3.0", installedAt: "2026-01-01" }, { version: "0.1.0" }],
    } },
    ".claude/kherep/local-inference/config.json": { model: "no backends here" },
  });
  const lines = snapshot(root);
  assert.equal(line(lines, "Enabled+installed plugins"), "Enabled+installed plugins (5): a@m@1.2.0, b@m@unknown, c@m@unknown, d@m@0.2.0, e@m@0.3.0");
  assert.equal(line(lines, "Local inference contract"), "Local inference contract: UNKNOWN (config not installed)");
});

test("with USERPROFILE empty and no CLAUDE_HOME the home is <HOME>/.claude; without either home only CLAUDE_HOME is read", () => {
  const root = home({ ".claude/settings.json": { enabledPlugins: { "x@m": true } }, ".claude.json": { mcpServers: { alpha: {} } } });
  const fromHome = snapshot(root, { USERPROFILE: "", CLAUDE_HOME: undefined });
  assert.equal(line(fromHome, "Enabled but missing"), "Enabled but missing (1): x@m");
  assert.match(line(fromHome, "Configured MCP names"), /: alpha$/);
  // No user home at all: .claude.json resolves against the hook's cwd, the mkdtemp root.
  const bare = snapshot(root, { USERPROFILE: "", HOME: "" });
  assert.match(line(bare, "Configured MCP names"), /: alpha$/);
});

test("git that cannot be found or cannot start is UNKNOWN, never an error", () => {
  const noGit = snapshot(home(), { PATH: "", Path: undefined });
  assert.match(line(noGit, "Workspace:"), /branch=UNKNOWN; HEAD=UNKNOWN$/);
  // A NUL byte in cwd makes the spawn itself throw.
  const nul = snapshot(home(), {}, JSON.stringify({ cwd: `${CWD}\u0000x` }));
  assert.match(line(nul, "Workspace:"), /branch=UNKNOWN; HEAD=UNKNOWN$/);
});

test("a cwd in a git checkout on a detached HEAD reports an empty branch and the HEAD", () => {
  const ws = path.join(TMP, "git-ws");
  const repo = path.join(ws, "repo");
  const hooks = path.join(ws, "no-hooks");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(hooks);
  // A throwaway repository: identity and an empty hooks directory are set per command.
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com",
    "-c", `core.hooksPath=${hooks}`, ...args], { encoding: "utf8" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "fixture");
  git("checkout", "-q", "--detach");
  const head = git("rev-parse", "HEAD").stdout.trim();
  const lines = snapshot(home(), { KHEREP_WORKSPACE: ws }, JSON.stringify({ cwd: repo }));
  assert.match(line(lines, "Workspace:"), new RegExp(`; branch=; HEAD=${head}$`));
});

test("a cwd-less payload takes the configured workspace as cwd", () => {
  assert.match(line(snapshot(home(), {}, "{}"), "Workspace:"), /^Workspace: cwd=D:\/Work;/);
  assert.match(line(snapshot(home(), {}, ""), "Workspace:"), /^Workspace: cwd=D:\/Work;/);
});

test("input it cannot use fails open: no JSON, and a backend entry that is null", () => {
  assert.deepEqual(snapshot(home(), {}, "not json"), []);
  const root = home({ ".claude/kherep/local-inference/config.json": { backends: { win: null } } });
  assert.deepEqual(snapshot(root), []);
});
