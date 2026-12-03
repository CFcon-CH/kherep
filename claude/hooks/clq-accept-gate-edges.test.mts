#!/usr/bin/env node
// Issue #1116: clq-accept-gate.mts on the inputs it must fail open on, and the transcript
// shapes it reads the last assistant message from. Every case runs the hook as a child
// with a mkdtemp transcript; a block is stdout `{"decision":"block"}`, anything else allows.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { edgePreload } from "./hook-edge-preload.fixture.mts";

const HOOK = path.join(import.meta.dirname, "clq-accept-gate.mts");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clq-edges-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const PRELOAD = edgePreload(TMP);
const WORKSPACE = "D:\\Work";
const CWD = "D:\\Work\\kherep";
const BAD_BUILD = "Dispatched: 1 agents\nOutcomes: build-surgical -> x\nEvidence: npm test 3/3";
let seq = 0;

function transcript(lines: unknown[]): string {
  const file = path.join(TMP, `t-${++seq}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n", "utf8");
  return file;
}
const assistant = (content: unknown) => ({ type: "assistant", message: { role: "assistant", content } });

// "block", "allow" (exit 0, silent) or the unexpected output; a non-zero exit fails the case.
function verdict(input: string, env: Record<string, string> = {}, args: string[] = [HOOK]): string {
  const r = spawnSync(process.execPath, args, { input, encoding: "utf8", windowsHide: true,
    env: { ...process.env, KHEREP_WORKSPACE: WORKSPACE, ...env } });
  assert.equal(r.status, 0, r.stderr);
  if (!r.stdout.trim()) return "allow";
  return JSON.parse(r.stdout).decision === "block" ? "block" : r.stdout;
}
const stop = (transcriptPath: unknown) => verdict(JSON.stringify({ transcript_path: transcriptPath, cwd: CWD }));

test("the last assistant message is read from string or block content, past other lines", () => {
  assert.equal(stop(transcript([assistant(BAD_BUILD)])), "block");
  assert.equal(stop(transcript([assistant([null, { type: "tool_use" }, { type: "text", text: BAD_BUILD }])])), "block");
  // A trailing user line and a line that is no JSON are skipped on the way back.
  assert.equal(stop(transcript([assistant(BAD_BUILD), { message: { role: "user", content: "ok" } }, "{not json"])), "block");
});

test("no readable assistant text allows: object content, no assistant line, no transcript", () => {
  assert.equal(stop(transcript([assistant({ text: BAD_BUILD }), { message: { role: "user", content: BAD_BUILD } }])), "allow");
  assert.equal(stop(transcript([{ message: { role: "user", content: BAD_BUILD } }, { type: "summary" }])), "allow");
  assert.equal(stop(path.join(TMP, "missing.jsonl")), "allow");
  assert.equal(stop({ path: "t.jsonl" }), "allow");
});

test("a receipt is a line-start Dispatched: or a mid-line Dispatched: with a count", () => {
  assert.equal(stop(transcript([assistant(`We Dispatched: 2 agents\nOutcomes: build-surgical -> x\nEvidence: npm test 3/3`)])), "block");
  assert.equal(stop(transcript([assistant(`${BAD_BUILD}\nAccept: C1 PASS | C2 PASS | C3 PASS | C4 PASS | iters 1/3`)])), "allow");
});

test("stdin the hook cannot use fails open: empty, JSON null, unreadable", () => {
  assert.equal(verdict(""), "allow");
  assert.equal(verdict("null"), "allow");
  assert.equal(verdict(JSON.stringify({ cwd: CWD }), { KHEREP_EDGE_STDIN_TEXT: "1" }, ["--import", PRELOAD, HOOK]), "allow");
});
