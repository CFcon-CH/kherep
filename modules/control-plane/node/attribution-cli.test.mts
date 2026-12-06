// Issue #325, PR-A. `kherep-node attribution [--branch] [--pr] [--repo]
// [--since <hours>] [--json]` reads the local attribution log.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { appendAttribution, type AttributionRecord } from "./attribution.mts";
import { runAttribution } from "./attribution-cli.mts";
import { main } from "./cli.mts";
import { nodePaths, type NodePaths } from "./config.mts";

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-10-08T12:00:00.000Z");

function seeded(t: TestContext, rows?: Partial<AttributionRecord>[]): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-attribution-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = nodePaths(root);
  const base: AttributionRecord = { v: 1, ts: "", kind: "push", sessionId: "synthetic-claude-1", runtime: "claude",
    sessionSource: "CLAUDE_CODE_SESSION_ID", repo: "example/repo", toplevel: "/synthetic/repo", branch: "feat/a",
    remoteRef: "refs/heads/feat/a", sha: "a".repeat(40), pr: null };
  const defaultRows: Partial<AttributionRecord>[] = [
    { ts: new Date(NOW - 30 * HOUR).toISOString() },
    { ts: new Date(NOW - 2 * HOUR).toISOString(), kind: "pr-create", remoteRef: null, pr: 7, prSource: "stdout" },
    { ts: new Date(NOW - HOUR).toISOString(), branch: "feat/b", remoteRef: "refs/heads/feat/b", sha: "b".repeat(40),
      repo: "example/other",
      sessionId: "synthetic-codex-1", runtime: "codex", sessionSource: "marker" },
  ];
  for (const row of rows ?? defaultRows) appendAttribution(paths, { ...base, ...row }, NOW);
  return paths;
}

function run(paths: NodePaths, argv: string[]): { code: number; out: string; err: string } {
  let out = "";
  let err = "";
  const code = runAttribution(argv, { paths, now: () => NOW, write: (text) => (out += text), warn: (text) => (err += text) });
  return { code, out, err };
}

const shas = (out: string): string[] => (JSON.parse(out) as AttributionRecord[]).map((entry) => `${entry.kind}:${entry.branch}`);

test("--json prints every record, oldest first", (t) => {
  const result = run(seeded(t), ["--json"]);
  assert.equal(result.code, 0);
  assert.deepEqual(shas(result.out), ["push:feat/a", "pr-create:feat/a", "push:feat/b"]);
});

test("--branch, --pr, --repo and --since filter the records", (t) => {
  const paths = seeded(t);
  assert.deepEqual(shas(run(paths, ["--json", "--branch", "feat/b"]).out), ["push:feat/b"]);
  assert.deepEqual(shas(run(paths, ["--json", "--pr", "7"]).out), ["pr-create:feat/a"]);
  assert.deepEqual(shas(run(paths, ["--json", "--repo", "example/repo"]).out), ["push:feat/a", "pr-create:feat/a"]);
  assert.deepEqual(shas(run(paths, ["--json", "--since", "3"]).out), ["pr-create:feat/a", "push:feat/b"]);
  assert.deepEqual(shas(run(paths, ["--json", "--branch", "feat/a", "--since", "24"]).out), ["pr-create:feat/a"]);
});

// `git push origin main:feat/c` records the local branch main; asking for the
// branch the PR uses must still find it.
test("--branch also matches the pushed remote branch", (t) => {
  const paths = seeded(t);
  appendAttribution(paths, { v: 1, ts: new Date(NOW).toISOString(), kind: "push", sessionId: "synthetic-claude-2",
    runtime: "claude", sessionSource: "CLAUDE_CODE_SESSION_ID", repo: "example/repo", toplevel: "/synthetic/repo",
    branch: "main", remoteRef: "refs/heads/feat/c", sha: "c".repeat(40), pr: null }, NOW);
  assert.deepEqual(shas(run(paths, ["--json", "--branch", "feat/c"]).out), ["push:main"]);
  assert.deepEqual(shas(run(paths, ["--json", "--branch", "c"]).out), []);
});

test("the text form prints one line per record with session, runtime, repo, branch, sha and PR", (t) => {
  const lines = run(seeded(t), ["--branch", "feat/a"]).out.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /pr-create.*example\/repo.*feat\/a.*aaaaaaa.*#7.*claude.*synthetic-claude-1/);
});

test("the text form prints a dash in each missing repo, branch or sha column", (t) => {
  const paths = seeded(t, [
    { ts: new Date(NOW - 3 * HOUR).toISOString(), repo: null },
    { ts: new Date(NOW - 2 * HOUR).toISOString(), branch: null },
    { ts: new Date(NOW - HOUR).toISOString(), sha: null },
  ]);
  assert.deepEqual(run(paths, []), {
    code: 0,
    out: [
      "2026-10-08T09:00:00.000Z push - feat/a aaaaaaa - claude:synthetic-claude-1 (CLAUDE_CODE_SESSION_ID)",
      "2026-10-08T10:00:00.000Z push example/repo - aaaaaaa - claude:synthetic-claude-1 (CLAUDE_CODE_SESSION_ID)",
      "2026-10-08T11:00:00.000Z push example/repo feat/a - - claude:synthetic-claude-1 (CLAUDE_CODE_SESSION_ID)",
    ].join("\n") + "\n",
    err: "",
  });
});

test("an empty log prints nothing in text form and [] in JSON", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-attribution-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(run(nodePaths(root), []), { code: 0, out: "", err: "" });
  assert.deepEqual(JSON.parse(run(nodePaths(root), ["--json"]).out), []);
});

test("bad arguments print the usage and exit 2", (t) => {
  const paths = seeded(t);
  for (const argv of [["--pr", "x"], ["--since", "-1"], ["--nope"], ["extra"]]) {
    const result = run(paths, argv);
    assert.equal(result.code, 2, argv.join(" "));
    assert.match(result.err, /^usage:\n {2}kherep-node attribution /);
  }
});

test("cli.mts dispatches attribution before its own argument parsing", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-attribution-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.KHEREP_CONFIG_DIR;
  process.env.KHEREP_CONFIG_DIR = root;
  t.after(() => (previous === undefined ? delete process.env.KHEREP_CONFIG_DIR : (process.env.KHEREP_CONFIG_DIR = previous)));
  const logged: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string) => (logged.push(String(chunk)), true));
  assert.equal(await main(["attribution", "--json", "--since", "1"]), 0);
  t.mock.restoreAll();
  assert.deepEqual(JSON.parse(logged.join("")), []);
});
