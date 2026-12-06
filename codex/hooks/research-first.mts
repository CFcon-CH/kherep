#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  brainSearchCommand, codexConfigPath, gitRepositoryOf, workspaceFor, type EnvLike,
} from "./research-common.mts";
import type { Exists } from "./research-transcript.mts";
import { installedRecallEnvironment, peerNoticeOnly, recall, recallContext, type RecallOutput } from "./kb-recall.mts";
import { saveRecallEvidence } from "./kb-recall-evidence.mts";

export function promptContext(
  value: unknown,
  env: EnvLike = process.env,
  configPath?: string,
  exists?: Exists,
  recallStatus?: RecallOutput["status"],
): string {
  const workspace = workspaceFor(value, env);
  if (!workspace) return "";
  const payload = value as { cwd?: unknown; prompt?: unknown };
  if (peerNoticeOnly(payload.prompt)) return "";
  const lines = [
    "RESEARCH FIRST (ROUTING.md, Evidence first): classify this prompt. Answer a banal prompt directly. For a relevant prompt, research before answering:",
  ];
  if (recallStatus === "hit" || recallStatus === "empty") {
    lines.push("1. Central Brain: automatic recall completed. Use the evidence below and verify any source before relying on it.");
  } else if (recallStatus === "privacy") {
    lines.push("1. Central Brain: recall was skipped for privacy. Preserve the privacy boundary when assessing this turn.");
  } else {
    lines.push(`1. Central Brain: ${brainSearchCommand(workspace, configPath || codexConfigPath(env))}. Search terms follow the privacy classification; private content never goes to Atlassian. A lookup attempt is evidence of process, not proof that the lookup succeeded.`,
      'If sandbox networking blocks this read-only broker search, request command-scoped approval with sandbox_permissions="require_escalated". Headless research needs codex exec --approve-for-me so the request can be reviewed. Keep the sandbox and privacy guards; an unavailable lookup is UNKNOWN, not evidence of a service outage.');
  }
  if (gitRepositoryOf(payload.cwd, exists)) {
    lines.push("2. Code graph: this working directory is in a repository. If code changes, query codebase-memory first (mcp__codebase_memory_mcp__* or mcp__codebase-memory-mcp__*).");
  }
  lines.push("Compare the evidence with the answer. If research is not relevant, end the final response with [research: none - <reason>].");
  return lines.join("\n");
}

async function main(): Promise<void> {
  try {
    const input = JSON.parse((await (await import("./stdin-reader.mts")).readStdinBytes({ maxBytes: null })).toString("utf8") || "{}");
    const installed = installedRecallEnvironment();
    const env = installed ?? process.env;
    const outcome = installed && input?.hook_event_name === "UserPromptSubmit" ? await recall(input, { env }) : null;
    const reminder = promptContext(input, env, undefined, undefined, outcome?.status);
    if (!outcome) {
      if (reminder) process.stdout.write(reminder);
      return;
    }
    const context = [reminder, recallContext(outcome)].filter(Boolean).join("\n\n");
    const document = JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } });
    await new Promise<void>((resolve, reject) => process.stdout.write(document, (error) => error ? reject(error) : resolve()));
    if (outcome.status !== "unavailable") saveRecallEvidence(input, outcome.status, context, env);
  } catch {
    // Recall never blocks prompt submission.
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1] || "";
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href
      || import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch { return false; }
}

if (isMainModule()) await main();
