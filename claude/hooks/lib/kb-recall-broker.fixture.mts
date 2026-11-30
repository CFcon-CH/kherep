#!/usr/bin/env node
// Test fixture for issue #1031: a fake Claude Confluence broker. Tests copy it
// to <temp workspace>/tools/atl-confluence-ccoder.mts, so the recall hooks
// spawn it exactly as they spawn the real broker, and no test reaches
// Atlassian, the model provider or real credentials.
//
// KB_RECALL_FAKE_SCRIPT names a JSON file {stdout, stderr, exit, delayMs}.
// KB_RECALL_FAKE_MARKER, when set, gets one JSON line per start: pid, argv and
// the semantic context marker the hook passed (issue #1028).
import fs from "node:fs";

const marker = process.env.KB_RECALL_FAKE_MARKER;
if (marker) fs.appendFileSync(marker, `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), context: process.env.KHEREP_SEMANTIC_CONTEXT })}\n`);
const script = JSON.parse(fs.readFileSync(String(process.env.KB_RECALL_FAKE_SCRIPT), "utf8")) as
  { stdout?: string; stderr?: string; exit?: number; delayMs?: number };
setTimeout(() => {
  if (script.stdout) process.stdout.write(script.stdout);
  if (script.stderr) process.stderr.write(script.stderr);
  process.exitCode = script.exit ?? 0;
}, script.delayMs ?? 0);
