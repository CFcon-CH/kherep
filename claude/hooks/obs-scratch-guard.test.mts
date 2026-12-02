// Issue #1083. obs-scratch-guard.mts run as the process the dispatcher and the hook
// runtime start: silent for every agent but claude-obs, even without its lib; a claude-obs
// Write or Bash call outside obs-<agent_id> is denied with a reason naming that directory;
// SubagentStart hands claude-obs the directory line. Synthetic payloads only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { declareCopy } from "../../bootstrap/coverage-copy-fixture.mts";
import { warningText } from "./lib/tool-event-shape.mts";

const GUARD = path.join(import.meta.dirname, "obs-scratch-guard.mts");
const SCRATCH = "C:\\Users\\synthetic\\AppData\\Local\\Temp\\claude\\x\\s1\\scratchpad";
const DIR = "C:/Users/synthetic/AppData/Local/Temp/claude/x/s1/scratchpad/obs-agent-a";
const BROKER = "node C:/Users/synthetic/.claude/kherep/tools/atl-confluence-ccoder.mts";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "obs-scratch-guard-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function run(input: unknown, guard = GUARD): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", guard],
    { input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const obs = (tool_name: string, tool_input: unknown, extra: Record<string, unknown> = {}) =>
  ({ hook_event_name: "PreToolUse", agent_type: "claude-obs", agent_id: "agent-a", scratchpad_dir: SCRATCH, tool_name, tool_input, ...extra });
const reasonOf = (stdout: string): string => {
  const out = JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  return out.hookSpecificOutput.permissionDecisionReason;
};
const silent = (r: ReturnType<typeof run>, label: string) => assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], label);

const OTHER_AGENTS: Record<string, unknown>[] = [
  { tool_name: "Write", tool_input: { file_path: "/anywhere/x.html" } },
  { tool_name: "Bash", tool_input: { command: "echo $HOME > /tmp/x" } },
  { tool_name: "Bash", agent_type: "general-purpose", agent_id: "agent-a", scratchpad_dir: SCRATCH, tool_input: { command: "cat x | tee y" } },
  { tool_name: "Write", agent_type: "claude-obs-2", agent_id: "bad id", tool_input: {} },
  { hook_event_name: "SubagentStart", agent_type: "Explore", agent_id: "agent-a", scratchpad_dir: SCRATCH },
  { tool_name: "Bash" }, {},
];

test("every payload whose agent_type is not claude-obs is silent", () => {
  for (const payload of OTHER_AGENTS) silent(run(payload), JSON.stringify(payload));
});

test("without its lib the guard stays silent for other agents and denies claude-obs", () => {
  const hooks = path.join(root, "nolib", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  const copy = path.join(hooks, "obs-scratch-guard.mts");
  fs.copyFileSync(GUARD, copy);
  declareCopy(GUARD, copy);
  for (const payload of OTHER_AGENTS) silent(run(payload, copy), JSON.stringify(payload));
  const r = run(obs("Write", { file_path: `${DIR}/body.html` }), copy);
  assert.equal(r.status, 0);
  assert.match(reasonOf(r.stdout), /^\[obs-scratch\] The scratch check could not judge this call/);
  silent(run(obs("Read", { file_path: "/x" }), copy), "a claude-obs Read needs no lib");
});

test("claude-obs: files in its own directory pass, everything else is denied naming the directory", () => {
  for (const payload of [obs("Write", { file_path: `${DIR}/body.html`, content: "x" }), obs("Write", { file_path: `${DIR.replace(/\//g, "\\")}\\body.html` }),
    obs("Bash", { command: `${BROKER} validate --format storage --body-file "${DIR}/body.html" --labels a,b` }),
    obs("Bash", { command: `${BROKER} related --space KB --title "t" --topic "x" --limit 3` }), obs("Read", { file_path: "C:/elsewhere/x" })]) {
    silent(run(payload), JSON.stringify(payload));
  }
  for (const payload of [obs("Write", { file_path: "C:/Users/synthetic/AppData/Local/Temp/claude/x/s1/scratchpad/obs1-body.html" }),
    obs("Write", { file_path: `${DIR.replace("obs-agent-a", "obs-agent-b")}/body.html` }),
    obs("Bash", { command: `${BROKER} stitch --space KB --id 1 --out "/tmp/receipt.json"` })]) {
    const reason = reasonOf(run(payload).stdout);
    assert.ok(reason.startsWith("[obs-scratch] ") && reason.includes(`${DIR}/`), reason);
    assert.doesNotMatch(reason, /obs1-body|obs-agent-b|\/tmp/);
  }
  const shell = reasonOf(run(obs("Bash", { command: `${BROKER} validate --body-file "$F"` })).stdout);
  assert.ok(shell.includes("literal arguments") && shell.includes(`${DIR}/`), shell);
  const nameOnly = reasonOf(run(obs("Write", { file_path: "/tmp/obs-agent-b/x" }, { scratchpad_dir: undefined })).stdout);
  assert.ok(nameOnly.includes("a directory named obs-agent-a"), nameOnly);
});

test("claude-obs without a valid id, scratchpad or readable call is denied (fail closed)", () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [obs("Bash", { command: `${BROKER} get --id 1` }, { agent_id: undefined }), /without agent id/],
    [obs("Write", { file_path: `${DIR}/b.html` }, { agent_id: "a/b" }), /without agent id/],
    [obs("Write", { file_path: `${DIR}/b.html` }, { scratchpad_dir: "relative" }), /without scratch directory/],
    [obs("Write", "not an object"), /could not judge/], [obs("Write", { file_path: `${DIR}/b.html` }, { tool_name: undefined }), /could not judge/],
  ];
  for (const [payload, reason] of cases) assert.match(reasonOf(run(payload).stdout), reason, JSON.stringify(payload));
});

test("SubagentStart gives claude-obs its directory line and nothing otherwise", () => {
  const start = (extra: Record<string, unknown>) => ({ hook_event_name: "SubagentStart", agent_type: "claude-obs", agent_id: "agent-a", ...extra });
  const out = JSON.parse(run(start({ scratchpad_dir: SCRATCH })).stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.equal(out.hookSpecificOutput.hookEventName, "SubagentStart");
  assert.ok(out.hookSpecificOutput.additionalContext.startsWith(`Observation scratch directory: ${DIR}/ - `), out.hookSpecificOutput.additionalContext);
  const named = JSON.parse(run(start({})).stdout) as { hookSpecificOutput: { additionalContext: string } };
  assert.ok(named.hookSpecificOutput.additionalContext.startsWith("Observation scratch directory name: obs-agent-a - "));
  for (const extra of [{ agent_id: "bad id" }, { scratchpad_dir: "relative" }]) silent(run(start(extra)), JSON.stringify(extra));
});

test("stdin that is no JSON object gives exactly the canonical event-shape warning", () => {
  const r = run("{synthetic");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse",
    additionalContext: warningText("obs-scratch-guard", "EVENT_ENVELOPE_INVALID") } }));
});
