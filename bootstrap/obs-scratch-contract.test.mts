// Issue #1083. Parallel claude-obs runs shared one session scratchpad and invented the same
// file names (obs1-body.html), so one run could file another run's body. Each run now owns
// the directory obs-<agent_id>, enforced at write time by hooks/obs-scratch-guard.mts with
// lib/obs-scratch-policy.mts. This pins the policy (T1-T3), the start-of-run line (T4), the
// wiring and the agent text (T5), and that every broker command claude-obs.md documents
// passes the guard once its placeholders hold concrete in-directory values.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  CONTEXT_PREFIX, DENY_TAG, scratchCommandIssue, scratchContextLine, scratchPathIssue, scratchTarget, type ScratchTarget,
} from "../claude/hooks/lib/obs-scratch-policy.mts";

const REPO = path.resolve(import.meta.dirname, "..");
const read = (relative: string): string => fs.readFileSync(path.join(REPO, relative), "utf8");
const SCRATCH = "C:/Users/synthetic/AppData/Local/Temp/claude/x/s1/scratchpad";
// target(id) uses SCRATCH; target(id, undefined) is a payload without scratchpad_dir.
const target = (id: string, ...scratchpad: unknown[]): ScratchTarget => {
  const t = scratchTarget(id, scratchpad.length ? scratchpad[0] : SCRATCH);
  assert.ok(typeof t === "object", `${id}: ${String(t)}`);
  return t;
};
const IDS = ["a", "b", "agent-a", "agent-a-b", "agent_b", "A", "a1b2c3d4e5f6"];
const BROKER = "node C:/Users/synthetic/.claude/kherep/tools/atl-confluence-ccoder.mts";

// Every path a run could try: each run's own files, the shared scratchpad, traversal,
// nesting, separators, case and relative forms.
function candidates(scratchpad: string): string[] {
  const paths: string[] = [];
  for (const id of IDS) {
    const dir = `${scratchpad}/obs-${id}`;
    paths.push(`${dir}/body.html`, `${dir}/decisions.tsv`, `${dir}/receipt.json`, `${dir.replace(/\//g, "\\")}\\body.html`,
      `${dir.toLowerCase()}/body.html`, `${dir}/../obs-${id}/body.html`, `${dir}/./body.html`, `${dir}//body.html`, `${dir}/sub/body.html`,
      `obs-${id}/body.html`, `./obs-${id}/body.html`, `/tmp/obs-${id}/body.html`, `${dir}/`, `${dir}/body.html/`,
      ...IDS.map((other) => `${dir}/obs-${other}/body.html`), `${scratchpad}/obs-${id}-x/body.html`);
  }
  paths.push(`${scratchpad}/body.html`, `${scratchpad}/obs1-body.html`, "C:/body.html", "", "body.html");
  return paths;
}

test("T1: two agent ids never share an admissible path", () => {
  for (const scratchpad of [SCRATCH, undefined]) {
    for (const candidate of candidates(SCRATCH)) {
      const owners = IDS.filter((id) => scratchPathIssue(candidate, target(id, scratchpad), "win32") === null);
      assert.ok(owners.length <= 1, `${candidate} is admissible for ${owners.join(", ")}`);
      for (const id of owners) assert.equal(candidate.replace(/\\/g, "/").split("/").at(-2), `obs-${id}`, candidate);
      const viaBash = IDS.filter((id) => scratchCommandIssue(`${BROKER} validate --format storage --body-file "${candidate}" --labels a`,
        target(id, scratchpad), "win32") === null);
      assert.ok(viaBash.length <= 1, `bash ${candidate} is admissible for ${viaBash.join(", ")}`);
    }
  }
});

test("T2: only a plain file directly in the run's own directory is admissible", () => {
  const own = target("agent-a");
  for (const ok of [`${SCRATCH}/obs-agent-a/body.html`, `${SCRATCH.replace(/\//g, "\\")}\\obs-agent-a\\body.html`,
    `${SCRATCH.toUpperCase()}/obs-agent-a/body.html`, `${SCRATCH}/obs-agent-a/stitch-decisions_1.tsv`]) {
    assert.equal(scratchPathIssue(ok, own, "win32"), null, ok);
  }
  for (const bad of [`${SCRATCH}/obs-agent-a/../obs-agent-a/body.html`, `${SCRATCH}/obs-agent-a/./body.html`, `${SCRATCH}/obs-AGENT-A/body.html`,
    `${SCRATCH}/obs-agent-a/.hidden`, `${SCRATCH}/obs-agent-a/body.html:stream`, `${SCRATCH}/obs-agent-a/body html`, `${SCRATCH}/obs-agent-a`,
    `${SCRATCH}x/obs-agent-a/body.html`, `/c/Users/synthetic/AppData/Local/Temp/claude/x/s1/scratchpad/obs-agent-a/body.html`,
    "obs-agent-a/body.html", `${SCRATCH}/obs-agent-a/body.html\n`, 42, null]) {
    assert.equal(scratchPathIssue(bad, own, "win32"), "path", String(bad));
  }
  // Case-insensitive prefix only on Windows; the id segment is always exact.
  assert.equal(scratchPathIssue(`${SCRATCH.toUpperCase()}/obs-agent-a/body.html`, own, "linux"), "path");
  // Without a scratchpad the name rule holds: an absolute path whose parent is obs-<id>.
  const nameOnly = target("agent-a", undefined);
  assert.equal(nameOnly.dir, null);
  assert.equal(scratchPathIssue("/tmp/anything/obs-agent-a/body.html", nameOnly, "linux"), null);
  for (const bad of ["obs-agent-a/body.html", "/tmp/obs-agent-b/body.html", "/tmp/obs-agent-a/../obs-agent-a/body.html"]) {
    assert.equal(scratchPathIssue(bad, nameOnly, "linux"), "path", bad);
  }
  for (const id of ["", "a b", "a/b", "x".repeat(65), 7, undefined]) assert.equal(scratchTarget(id, SCRATCH), "no-id", String(id));
  for (const scratchpad of ["relative/dir", "C:/a/../b", "/tmp/a\nb", "", 5, "/"]) assert.equal(scratchTarget("a", scratchpad), "bad-scratchpad", String(scratchpad));
});

test("T3: Bash commands name file flags only as separate literal in-directory paths", () => {
  const own = target("agent-a");
  const dir = `${SCRATCH}/obs-agent-a`;
  for (const ok of [`${BROKER} stitch --space KB --id 123 --out "${dir}/receipt.json" --topic "a --out /elsewhere/x"`,
    `${BROKER} related --space KB --title "It's a title; with | chars & more" --topic 'single quoted' --limit 3`,
    `${BROKER} create --space KB --title "t" --format storage --body-file ${dir}/body.html --labels a,b`,
    `${BROKER} search --space KB --query "x"`, `node C:/Users/J\u00fcrgen/.claude/kherep/tools/atl-confluence-ccoder.mts get --id 1`, `echo "\${CLAUDE_CONFIG_DIR:-\$HOME/.claude}"`]) {
    assert.equal(scratchCommandIssue(ok, own, "win32"), null, ok);
  }
  for (const [bad, issue] of [
    [`${BROKER} validate --body-file "${SCRATCH}/body.html"`, "path"],
    [`${BROKER} validate --body-file "${dir}/body.html" --out "${SCRATCH}/obs-b/r.json"`, "path"],
    [`${BROKER} stitch --space KB --id 1 --candidates "${dir}/r.json" --decisions`, "path"],
    [`${BROKER} validate --body-file="${dir}/body.html"`, "shell"],
    [`${BROKER} validate --body-file "$F"`, "shell"], [`${BROKER} validate --body-file "${dir}/\`x\`"`, "shell"],
    [`${BROKER} validate --title 'a $HOME'`, "shell"], [`${BROKER} validate --body-file "${dir}/b.html" > /tmp/x`, "shell"],
    [`cd /tmp && ${BROKER} get --id 1`, "shell"], [`${BROKER} get --id 1; rm -rf x`, "shell"], [`${BROKER} get --id 1 | tee x`, "shell"],
    [`${BROKER} validate --body-file ${dir}/*.html`, "shell"], [`${BROKER} validate --body-file ~/x.html`, "shell"],
    [`${BROKER} create --title "t" \\\n  --body-file "${dir}/body.html"`, "shell"], [`${BROKER} get --id "1`, "shell"],
    [`${BROKER} get --id 1\nrm x`, "shell"], [`${BROKER} validate --body-file C:\\x\\obs-agent-a\\b.html`, "shell"],
    [`echo "\${CLAUDE_CONFIG_DIR:-\$HOME/.claude}" > x`, "shell"], [42, "shell"],
  ] as [unknown, string][]) assert.equal(scratchCommandIssue(bad, own, "win32"), issue, String(bad));
});

test("T4: the start-of-run line names the full directory, or only its name without a scratchpad", () => {
  assert.equal(scratchContextLine(target("agent-a")).startsWith(`${CONTEXT_PREFIX}: ${SCRATCH}/obs-agent-a/ `), true);
  assert.equal(scratchContextLine(target("agent-a", "C:\\Temp\\scratchpad\\")).startsWith(`${CONTEXT_PREFIX}: C:/Temp/scratchpad/obs-agent-a/ `), true);
  assert.equal(scratchContextLine(target("agent-a", undefined)).startsWith(`${CONTEXT_PREFIX} name: obs-agent-a `), true);
});

test("T5: wired under Bash, Write and SubagentStart claude-obs, and named by the agent text", () => {
  const settings = JSON.parse(read("claude/settings.user.json")) as { hooks: Record<string, { matcher: string; hooks: { command: string }[] }[]> };
  const guard = '"__KHEREP_CLAUDE_HOME__/hooks/obs-scratch-guard.mts"';
  const groups = (event: string) => settings.hooks[event]!.filter((group) => group.hooks.some((hook) => hook.command.includes(guard)));
  assert.deepEqual(groups("PreToolUse").map((group) => group.matcher), ["Bash", "Write"]);
  for (const group of groups("PreToolUse")) assert.ok(group.hooks.some((hook) => / pretool "[^"]+\/guard-dispatch\.mts" .*obs-scratch-guard/.test(hook.command)));
  assert.deepEqual(groups("SubagentStart").map((group) => [group.matcher, group.hooks.map((hook) => hook.command)]),
    [["claude-obs", [`node "__KHEREP_CLAUDE_HOME__/kherep/hook-runtime/entry.mts" reader ${guard}`]]]);
  const obs = read("claude/agents/claude-obs.md");
  assert.ok(obs.includes(`\`${CONTEXT_PREFIX}: <path>/\``) && obs.includes(`\`${DENY_TAG}\``), "claude-obs.md names the line and the tag");
  assert.match(obs, new RegExp(`second \`\\${DENY_TAG.slice(0, -1)}\\]\` refusal is \`OBS-RESULT: failed obs-scratch refused\``));
  assert.ok(read("bootstrap/manifest/files.txt").split("\n").includes("hooks/lib/obs-scratch-policy.mts"));
});

// Point 1 of the build brief: every broker line exactly as documented, placeholders filled.
const FILL: [string, string][] = [
  ["<confluence.json broker>", BROKER], ["<spaceKey>", "KB"], ["<the title you are about to use>", "A title"],
  ["<the finding sentence>", "A finding sentence."], ["<the new page id>", "123456"], ["<known id>", "123456"],
  ["<the id the nodes map gives for that node>", "98765"], ["<the id the map gives for that shelf>", "98765"], ["<short title>", "A short title"],
  ["<assigned scratch receipt path>", `${SCRATCH}/obs-agent-a/receipt.json`], ["<the receipt path step 1 printed>", `${SCRATCH}/obs-agent-a/receipt.json`],
  ["<assigned scratch decisions path>", `${SCRATCH}/obs-agent-a/decisions.tsv`], ["<assigned scratch body path>", `${SCRATCH}/obs-agent-a/body.html`],
  ["<the create labels>", "type-observation,evidence-assumed,status-author-model"],
  ["type-observation,evidence-<value>,status-author-model[,session-<session-id from the brief>]", "type-observation,evidence-assumed,status-author-model,session-abc-1"],
];

test("every broker command claude-obs.md documents passes the guard with in-directory paths", () => {
  const lines = read("claude/agents/claude-obs.md").split(/\r?\n/).filter((line) => /^ +<confluence\.json broker> (?!<verb> \.\.\.$)/.test(line));
  assert.ok(lines.length >= 7, `documented broker lines: ${lines.length}`);
  for (const line of lines) {
    let command = line.trim();
    for (const [from, to] of [...FILL].sort((x, y) => y[0].length - x[0].length)) command = command.split(from).join(to);
    assert.doesNotMatch(command, /[<>[\]]/, `unfilled placeholder: ${command}`);
    assert.equal(scratchCommandIssue(command, target("agent-a"), "win32"), null, command);
  }
});
