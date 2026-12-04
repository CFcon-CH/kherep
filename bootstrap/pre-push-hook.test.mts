// Issue #325, PR-A. The pre-push git hook writes one attribution record per
// pushed ref, for repositories inside the workspace only, and never fails a
// push. Real git runs the hook from a copy with the mode bit set, beside the
// self-contained attribution-record.mts, the way the installer places both.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import * as record from "../claude/kherep/githooks/attribution-record.mts";
import * as broker from "../modules/github-broker/attribution.mts";
import { appendAttribution, readAttribution, repoSlug, writePendingMarker } from "../modules/control-plane/node/attribution.mts";
import { configRoot, nodePaths } from "../modules/control-plane/node/config.mts";
import { declareCopy } from "./coverage-copy-fixture.mts";

const githooks = path.resolve(import.meta.dirname, "..", "claude", "kherep", "githooks");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-pre-push-")));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const workspace = path.join(root, "ws");
const hooks = path.join(root, "runtime", "kherep", "githooks");
fs.mkdirSync(hooks, { recursive: true });
const hookLib = path.join(root, "runtime", "hooks", "lib");
fs.mkdirSync(hookLib, { recursive: true });
fs.copyFileSync(path.resolve(githooks, "../../hooks/lib/stdin-reader.mts"), path.join(hookLib, "stdin-reader.mts"));
for (const name of ["pre-push", "attribution-record.mts"]) fs.copyFileSync(path.join(githooks, name), path.join(hooks, name));
declareCopy(path.resolve(githooks, "../../hooks/lib/stdin-reader.mts"), path.join(hookLib, "stdin-reader.mts"));
declareCopy(path.join(githooks, "attribution-record.mts"), path.join(hooks, "attribution-record.mts"));
fs.chmodSync(path.join(hooks, "pre-push"), 0o755);

const DAY = 24 * 60 * 60_000;

test("P-D attribution records branch and tag refs and trims unusable history", () => {
  const config = fs.mkdtempSync(path.join(root, "direct-record-"));
  const toplevel = path.join(config, "checkout");
  const control = path.join(config, "control-plane");
  const pending = path.join(control, "attribution", "pending");
  const marker = path.join(pending, `${record.markerKey(toplevel)}.json`);
  const ledger = path.join(control, "attribution.jsonl");
  const now = Date.parse("2026-08-20T12:00:00.000Z");
  const kept = { v: 1, ts: new Date(now - 90 * DAY + 1).toISOString(), kind: "push", sha: "1".repeat(40) };
  const expired = { ...kept, ts: new Date(now - 90 * DAY).toISOString() };
  fs.mkdirSync(pending, { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ sessionId: "synthetic-session", runtime: "codex",
    at: new Date(now - 120_000).toISOString() }));
  fs.writeFileSync(ledger, [JSON.stringify(expired), "invalid json", JSON.stringify(kept), ""].join("\n"));
  const branchSha = "a".repeat(40);
  const tagSha = "b".repeat(40);
  const oldSha = "0".repeat(40);
  const input = [
    `refs/heads/topic ${branchSha} refs/heads/shared-topic ${oldSha}`,
    "refs/heads/malformed too-few",
    `refs/tags/v1 ${tagSha} refs/tags/v1 ${oldSha}`,
    "",
  ].join("\r\n");

  assert.equal(record.recordPush("https://git.example.invalid/synthetic/project.git", toplevel, input,
    { KHEREP_CONFIG_DIR: config }, now), 2);
  const common = { v: 1, ts: new Date(now).toISOString(), kind: "push", sessionId: "synthetic-session",
    runtime: "codex", sessionSource: "marker", repo: "synthetic/project", toplevel, pr: null };
  const lines = fs.readFileSync(ledger, "utf8").trimEnd().split("\n");
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [
    kept,
    { ...common, branch: "topic", remoteRef: "refs/heads/shared-topic", sha: branchSha },
    { ...common, branch: null, remoteRef: "refs/tags/v1", sha: tagSha },
  ]);
  assert.equal(fs.existsSync(marker), false);
});

const SUBJECT = "synthetic secret subject do-not-record";
// The host's own session and Kherep variables must not leak into a case.
const globalConfig = path.join(root, "gitconfig-global");
fs.writeFileSync(globalConfig, "");
const hostEnv = {
  PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT,
  GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1",
  ...(process.env.NODE_V8_COVERAGE === undefined ? {} : { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE }),
};

let seq = 0;

interface Case { repo: string; config: string; branch: string }

function git(cwd: string, args: string[], env: Record<string, string | undefined> = {}): string {
  const result = spawnSync("git", ["-c", `core.hooksPath=${hooks}`, "-c", "user.name=Synthetic",
    "-c", "user.email=synthetic@example.com", ...args], { cwd, encoding: "utf8", env: { ...hostEnv, ...env } });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

// A repository at <base>/<name> with a bare remote named example/repo and one
// commit on a fresh branch, ready to push.
function setup(base = workspace): Case {
  const n = ++seq;
  const repo = path.join(base, `repo-${n}`);
  const remote = path.join(root, "remotes", `r${n}`, "example", "repo.git");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(remote, { recursive: true });
  git(remote, ["init", "-q", "--bare"]);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["remote", "add", "origin", remote]);
  fs.writeFileSync(path.join(repo, "a.txt"), `${n}\n`);
  git(repo, ["add", "a.txt"]);
  git(repo, ["commit", "-q", "-m", SUBJECT]);
  const branch = `feat/case-${n}`;
  git(repo, ["switch", "-q", "-c", branch]);
  return { repo, config: path.join(root, `config-${n}`), branch };
}

function push(c: Case, env: Record<string, string | undefined> = {}): void {
  git(c.repo, ["push", "-q", "origin", c.branch], { KHEREP_WORKSPACE: workspace, KHEREP_CONFIG_DIR: c.config, ...env });
}

const logOf = (c: Case) => nodePaths(c.config).attribution;
const recordsOf = (c: Case) => readAttribution(nodePaths(c.config));

function assertPushRecord(c: Case, session: { sessionId: string; runtime: string; sessionSource: string }): void {
  const records = recordsOf(c);
  assert.equal(records.length, 1, JSON.stringify(records));
  const [entry] = records;
  assert.deepEqual({ ...entry, ts: undefined }, {
    v: 1, ts: undefined, kind: "push", ...session, repo: "example/repo",
    toplevel: git(c.repo, ["rev-parse", "--show-toplevel"]), branch: c.branch, remoteRef: `refs/heads/${c.branch}`,
    sha: git(c.repo, ["rev-parse", "HEAD"]), pr: null,
  });
  assert.ok(Math.abs(Date.parse(entry!.ts) - Date.now()) < 60_000, entry!.ts);
  assert.ok(!fs.readFileSync(logOf(c), "utf8").includes(SUBJECT), "the commit subject is never recorded");
}

test("a push from a Claude session records CLAUDE_CODE_SESSION_ID", () => {
  const c = setup();
  push(c, { CLAUDE_CODE_SESSION_ID: "synthetic-claude-1" });
  assertPushRecord(c, { sessionId: "synthetic-claude-1", runtime: "claude", sessionSource: "CLAUDE_CODE_SESSION_ID" });
});

test("a push from a node-started Codex task records KHEREP_SESSION_ID", () => {
  const c = setup();
  push(c, { KHEREP_SESSION_ID: "synthetic-codex-1" });
  assertPushRecord(c, { sessionId: "synthetic-codex-1", runtime: "codex", sessionSource: "KHEREP_SESSION_ID" });
});

test("a push after a Codex PreToolUse marker records and consumes the marker", () => {
  const c = setup();
  const paths = nodePaths(c.config);
  const toplevel = git(c.repo, ["rev-parse", "--show-toplevel"]);
  writePendingMarker(paths, toplevel, "synthetic-codex-2", "codex", Date.now());
  push(c);
  assertPushRecord(c, { sessionId: "synthetic-codex-2", runtime: "codex", sessionSource: "marker" });
  assert.deepEqual(fs.readdirSync(paths.attributionPending), [], "the marker is consumed");
});

test("a push without any session source, or with a stale marker, records unknown", () => {
  const c = setup();
  writePendingMarker(nodePaths(c.config), git(c.repo, ["rev-parse", "--show-toplevel"]), "synthetic-codex-3", "codex",
    Date.now() - 121_000);
  push(c, { CLAUDE_CODE_SESSION_ID: "../not-an-id" });
  assertPushRecord(c, { sessionId: "unknown", runtime: "unknown", sessionSource: "none" });
});

// Issue #780: the GitHub App broker records its own verified pushes.
test("a broker push (KHEREP_BROKER_PUSH) records nothing and still succeeds", () => {
  const c = setup();
  push(c, { CLAUDE_CODE_SESSION_ID: "synthetic-claude-6", KHEREP_BROKER_PUSH: "1" });
  assert.equal(fs.existsSync(logOf(c)), false);
  assert.equal(git(c.repo, ["ls-remote", "origin", c.branch]).split(/\s/)[0], git(c.repo, ["rev-parse", "HEAD"]));
});

test("nothing is recorded for a repository outside the workspace", () => {
  const c = setup(path.join(root, "outside"));
  push(c, { CLAUDE_CODE_SESSION_ID: "synthetic-claude-2" });
  assert.equal(fs.existsSync(logOf(c)), false);
});

test("reads the workspace from commit-policy when KHEREP_WORKSPACE is unset", () => {
  fs.writeFileSync(path.join(hooks, "commit-policy"), `workspace=${workspace.replace(/\\/g, "/")}\r\n`);
  try {
    const inside = setup();
    push(inside, { KHEREP_WORKSPACE: undefined, CLAUDE_CODE_SESSION_ID: "synthetic-claude-3" });
    assertPushRecord(inside, { sessionId: "synthetic-claude-3", runtime: "claude", sessionSource: "CLAUDE_CODE_SESSION_ID" });
    const outside = setup(path.join(root, "outside-policy"));
    push(outside, { KHEREP_WORKSPACE: undefined, CLAUDE_CODE_SESSION_ID: "synthetic-claude-3" });
    assert.equal(fs.existsSync(logOf(outside)), false);
  } finally {
    fs.rmSync(path.join(hooks, "commit-policy"), { force: true });
  }
});

// The coordinator's retention proof on the git-hook path.
test("a push trims records older than 90 days and keeps the fresh ones", () => {
  const c = setup();
  const paths = nodePaths(c.config);
  const base = { v: 1 as const, kind: "push" as const, sessionId: "synthetic-old", runtime: "claude" as const,
    sessionSource: "CLAUDE_CODE_SESSION_ID", repo: "example/old", toplevel: "/synthetic/old", branch: "old",
    remoteRef: "refs/heads/old", pr: null };
  appendAttribution(paths, { ...base, ts: new Date(Date.now() - 95 * DAY).toISOString(), sha: "1".repeat(40) }, Date.now() - 95 * DAY);
  appendAttribution(paths, { ...base, ts: new Date(Date.now() - DAY).toISOString(), sha: "2".repeat(40) }, Date.now() - DAY);
  push(c, { CLAUDE_CODE_SESSION_ID: "synthetic-claude-4" });
  assert.deepEqual(recordsOf(c).map((entry) => entry.sha), ["2".repeat(40), git(c.repo, ["rev-parse", "HEAD"])]);
});

test("the hook never fails a push, even when the log cannot be written", () => {
  const c = setup();
  fs.writeFileSync(c.config, "a file where the config directory should be\n");
  push(c, { CLAUDE_CODE_SESSION_ID: "synthetic-claude-5" });
  assert.equal(git(c.repo, ["ls-remote", "origin", c.branch]).split(/\s/)[0], git(c.repo, ["rev-parse", "HEAD"]));
});

test("the hook's config-root rule equals configRoot in config.mts on win32, darwin and linux", () => {
  const envs: NodeJS.ProcessEnv[] = [{}, { KHEREP_CONFIG_DIR: path.join(root, "explicit") },
    { APPDATA: path.join(root, "appdata") }, { XDG_CONFIG_HOME: path.join(root, "xdg") }];
  for (const platform of ["win32", "darwin", "linux"] as const) {
    for (const env of envs) {
      assert.equal(record.configRoot(env, platform), configRoot(env, platform), `${platform} ${JSON.stringify(env)}`);
      assert.equal(broker.configRoot(env, platform), configRoot(env, platform), `broker ${platform} ${JSON.stringify(env)}`);
    }
  }
});

test("the hook's repo slug and marker key equal the node module's", () => {
  for (const url of ["https://user:secret@git.example.test/example/repo.git", "git@git.example.test:example/repo.git",
    "/synthetic/example/repo.git", "C:\\synthetic\\example\\repo", "",
    // Issue #906: userinfo ends at its first "@"; both copies drop the same prefix.
    "git@github.example:o/r.git", "a@b@host:o/r", "@@host:o/r", "@host:o/r", "https://tok@host/o/r.git",
    `a${"@".repeat(50_000)}`]) assert.equal(record.repoSlug(url), repoSlug(url), url.slice(0, 80));
  const started = performance.now();
  assert.equal(record.repoSlug(`a${"@".repeat(50_000)}`), null);
  assert.ok(performance.now() - started < 200, "the hook's copy is linear on a run of @");
  const paths = nodePaths(path.join(root, "keys"));
  writePendingMarker(paths, "C:/Synthetic/Repo", "synthetic-codex-4", "codex", Date.now());
  const [file] = fs.readdirSync(paths.attributionPending);
  assert.equal(file, `${record.markerKey("C:/Synthetic/Repo", process.platform)}.json`);
  assert.equal(file, `${broker.markerKey("C:/Synthetic/Repo", process.platform)}.json`);
});
