#!/usr/bin/env node
/**
 * obs-scratch-guard.mts  -  PreToolUse guard on Write and Bash, SubagentStart context (issue #1083)
 *
 * Parallel claude-obs runs shared one session scratchpad and invented the same file
 * names, so a run could validate one body and file another run's. Each run now owns
 * the directory obs-<agent_id> (lib/obs-scratch-policy.mts), enforced at write time:
 *
 *   - SubagentStart (wired with matcher claude-obs; agent_type checked again here): a
 *     valid agent_id gets the additionalContext line naming <scratchpad_dir>/obs-<id>/,
 *     or only obs-<id> without scratchpad_dir. Any other case or error prints nothing;
 *     SubagentStart cannot block.
 *   - PreToolUse, any payload whose agent_type is not claude-obs: exit 0, no output.
 *     That check runs before any import outside node:, because the dispatcher denies
 *     every call host-wide when a guard cannot run.
 *   - PreToolUse, claude-obs: tool_name other than Write or Bash is allowed. A Write
 *     file_path, or every file flag of a Bash command, outside the run's directory is
 *     denied; so is a Bash command that is not literal words (expansion, escapes,
 *     newlines, unquoted operators or globs). A missing or invalid agent_id, an
 *     unusable scratchpad_dir, an unreadable call or a policy that cannot load is
 *     denied too (fail closed).
 *   - stdin that is no JSON object: the canonical event-shape warning (issue #808);
 *     the dispatcher already denies such stdin before any guard runs.
 *
 * PRIVACY. Reasons are constants plus obs-<id> and the validated scratchpad path the
 * harness supplied; no tool_input path or command reaches stdout.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const OBSERVATION_AGENT = "claude-obs";
const FAILED = "[obs-scratch] The scratch check could not judge this call, so it is refused; report OBS-RESULT: failed obs-scratch check unavailable.";

type PreToolOutput = { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } };
type StartOutput = { hookSpecificOutput: { hookEventName: "SubagentStart"; additionalContext: string } };

const deny = (reason: string): PreToolOutput =>
  ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export async function decide(value: unknown, platform: string = process.platform): Promise<PreToolOutput | StartOutput | null> {
  if (!record(value) || value.agent_type !== OBSERVATION_AGENT) return null;
  if (value.hook_event_name === "SubagentStart") {
    const policy = await import("./lib/obs-scratch-policy.mts");
    const target = policy.scratchTarget(value.agent_id, value.scratchpad_dir);
    return typeof target === "object"
      ? { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: policy.scratchContextLine(target) } } : null;
  }
  const tool = value.tool_name;
  if (typeof tool === "string" && tool !== "Write" && tool !== "Bash") return null;
  const policy = await import("./lib/obs-scratch-policy.mts");
  const target = policy.scratchTarget(value.agent_id, value.scratchpad_dir);
  if (typeof target !== "object") return deny(policy.NO_TARGET_REASON[target]);
  const input = value.tool_input;
  if (typeof tool !== "string" || !record(input)) return deny(FAILED);
  const issue = tool === "Write"
    ? policy.scratchPathIssue(input.file_path, target, platform)
    : policy.scratchCommandIssue(input.command, target, platform);
  return issue ? deny(policy.scratchDenyReason(issue, target)) : null;
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

async function main(): Promise<void> {
  let value: unknown;
  try { value = JSON.parse(await readStdin()); } catch { value = undefined; }
  if (!record(value)) {
    try { (await import("./lib/tool-event-shape.mts")).warnUnclassifiable(value, "obs-scratch-guard"); } catch { /* the dispatcher denies it */ }
    return;
  }
  let output: PreToolOutput | StartOutput | null;
  try {
    output = await decide(value);
  } catch {
    // A claude-obs tool call the policy could not judge is refused; a start gets no line.
    output = value.agent_type === OBSERVATION_AGENT && value.hook_event_name !== "SubagentStart" ? deny(FAILED) : null;
  }
  if (output) process.stdout.write(JSON.stringify(output));
}

// The isMainModule rule of obs-handback-gate.mts: the real path or the path as given.
function isMainModule(): boolean {
  const entry = process.argv[1] || "";
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href
      || import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) await main();
