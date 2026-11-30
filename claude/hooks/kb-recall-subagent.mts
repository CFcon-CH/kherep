#!/usr/bin/env node
/**
 * kb-recall-subagent.mts  -  SubagentStart hook, matcher "" (issue #1039)
 *
 * Hands a started subagent the recall block that kb-recall-dispatch.mts
 * recorded for its dispatch, as hookSpecificOutput.additionalContext, which
 * Claude Code adds before the subagent's first prompt. The mapping record ->
 * subagent and its limits are in lib/kb-recall-fallback.mts.
 *
 * No output: KHEREP_RECALL=off, no pending record of the agent type (a banal,
 * private, excluded or out-of-workspace dispatch records none), every pending
 * record already claimed. SubagentStart cannot block; any error prints nothing
 * and exits 0, so the subagent starts unchanged.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { claimPending } from "./lib/kb-recall-fallback.mts";
import { recallEnabled } from "./lib/kb-recall-gate.mts";
import { homeOf } from "./lib/kb-recall-log.mts";
import type { EnvLike } from "./lib/workspace-scope.mts";

export interface SubagentOutput {
  hookSpecificOutput: { hookEventName: "SubagentStart"; additionalContext: string };
}

export function subagentRecall(value: unknown, home: string, env: EnvLike = process.env, now: number = Date.now()): SubagentOutput | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || !recallEnabled(env)) return null;
  const block = claimPending(value as Record<string, unknown>, home, now);
  return block ? { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: block } } : null;
}

async function main(): Promise<void> {
  try {
    const input = (await (await import("./lib/stdin-reader.mts")).readStdinBytes({ maxBytes: null })).toString("utf8");
    const output = subagentRecall(JSON.parse(input || "{}"), homeOf(process.argv[1] || ""));
    if (output) process.stdout.write(JSON.stringify(output));
  } catch {
    // Fail open: the subagent starts without the block.
  }
}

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
