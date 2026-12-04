#!/usr/bin/env node
// Bind the sanitized brief using the parent Agent result's native child ID.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { observationBriefIssue } from "./lib/obs-brief-policy.mts";
import { homeOf, prune } from "./lib/obs-handback-state.mts";
import { briefRecord } from "./lib/obs-promotion-policy.mts";
import { bindRun } from "./lib/obs-run-binding.mts";

const UNBOUND = "Kherep obs-promotion: the Agent dispatch could not be bound to its child; check the handback by hand.";

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function decide(value: unknown, home: string): { systemMessage: string } | null {
  const event = object(value);
  if (event?.hook_event_name !== "PostToolUse" || (event.tool_name !== "Agent" && event.tool_name !== "Task")) return null;
  const input = object(event.tool_input);
  if (input?.subagent_type !== "claude-obs") return null;
  const result = object(event.tool_response);
  if (result?.status !== "completed" && result?.status !== "async_launched") return { systemMessage: UNBOUND };
  prune(home);
  if (typeof input.prompt !== "string" || observationBriefIssue(input.prompt)
    || !bindRun(home, event.session_id, result.agentId, event.tool_use_id, briefRecord(input.prompt))) {
    return { systemMessage: UNBOUND };
  }
  return null;
}

async function main(): Promise<void> {
  try {
    const value: unknown = JSON.parse((await (await import("./lib/stdin-reader.mts")).readStdinBytes({ maxBytes: null })).toString("utf8"));
    const output = decide(value, homeOf(process.argv[1] || ""));
    if (output) process.stdout.write(JSON.stringify(output));
  } catch {
    process.stdout.write(JSON.stringify({ systemMessage: UNBOUND }));
  }
}

// Match the invoked and resolved paths for compatibility with older Node versions.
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
