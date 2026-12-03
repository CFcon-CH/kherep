#!/usr/bin/env node
// Issue #1116: denial-journal.mts on call shapes the guards rarely see: malformed or bare
// environment prefixes, quoted and oversized commands, tool inputs of the wrong type, patch
// bodies in every field, and a fallback rename that times out or is refused for good. Pure
// functions run in process; the fs.promises seam is a stub, so nothing touches a real home.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type Fsp, PRIVATE_MARKER_PATTERN, WITHHELD, callLine, deliveredLine, guardOf, journalVerdict, markCaptureFailed, redactReason, targetOf,
} from "./denial-journal.mts";

// A marker term that is also a valid tag, taken from the pattern itself, so this file names none.
const TAG = PRIVATE_MARKER_PATTERN.source.split("|")[0]!;
const shell = (command: unknown, tool = "Bash") => targetOf({ tool_name: tool, tool_input: { command } });

test("the marker sample is a tag-shaped term of the pattern", () => {
  assert.match(TAG, /^[A-Za-z0-9._-]{1,40}$/);
  assert.match(TAG, PRIVATE_MARKER_PATTERN);
});

test("shell targets: bare, malformed or unterminated prefixes and programs are -", () => {
  for (const command of ["A=1", "A=1   ", "   ", "$env:1X=2; git", "$env:X 2; git", "$env:X='open; git", "$env:X=1 git",
    "\"unterminated git", 42, "x".repeat(65_537)]) {
    assert.equal(shell(command), "-", JSON.stringify(command).slice(0, 40));
  }
  assert.equal(shell("$env:A='x y'; $env:B=2; 'C:\\Program Files\\Git\\bin\\git.exe' status", "PowerShell"), "git.exe");
  assert.equal(shell("=x git"), "-");
  assert.equal(targetOf({ tool_name: "exec_command", tool_input: { cmd: "FOO=1 /usr/bin/npm test" } }), "npm");
});

test("file and patch targets: blank values, no cwd, every patch field, no patch header", () => {
  const cwd = "/work/repo";
  assert.equal(targetOf({ tool_name: "Read", tool_input: { file_path: "   " }, cwd }), "-");
  assert.equal(targetOf({ tool_name: "Read", tool_input: { path: "src/a.mts" } }), "<outside cwd>");
  assert.equal(targetOf({ tool_name: "Grep", tool_input: { path: "/work/repo" }, cwd }), "<outside cwd>");
  const body = "*** Begin Patch\n*** Update File: src/b.mts\n";
  assert.equal(targetOf({ tool_name: "apply_patch", tool_input: body, cwd }), "src/b.mts");
  for (const field of ["input", "patch", "command"]) {
    assert.equal(targetOf({ tool_name: "apply_patch", tool_input: { [field]: body }, cwd }), "src/b.mts", field);
  }
  assert.equal(targetOf({ tool_name: "apply_patch", tool_input: { input: "no header" }, cwd }), "-");
  assert.equal(targetOf({ tool_name: "apply_patch", cwd }), "-");
});

test("tool names and inputs of the wrong type give the neutral target and tool", () => {
  assert.equal(targetOf({ tool_name: 7, tool_input: { command: "git" } }), "-");
  assert.equal(targetOf({ tool_name: "Bash", tool_input: ["git"] }), "-");
  assert.equal(targetOf({ tool_name: "Agent", tool_input: { agent_type: "kherep-builder" } }), "kherep-builder");
  assert.equal(targetOf({ tool_name: "Task", tool_input: { subagent_type: "bad type!" } }), "-");
  const line = JSON.parse(callLine({ tool_name: "", agent_type: "bad type!" }, [{ decision: "deny" }]));
  assert.equal(line.tool, "-");
  assert.equal(line.agent_type, null);
  assert.deepEqual(line.denials, [{ guard: "guard", target: "-", reason: "", broken: false }]);
  assert.equal(JSON.parse(callLine({ tool_name: `mcp__${TAG}__read` }, [])).tool, WITHHELD);
});

test("reasons and tags: trailing punctuation stays, a lone header is the line, a private tag is guard", () => {
  assert.equal(redactReason("blocked writing /home/u/.claude/hooks/x.mts."), "blocked writing x.mts.");
  assert.equal(redactReason("Header only:"), "Header only:");
  // A UNC prefix with nothing but separators reduces to nothing.
  assert.equal(redactReason("see \\\\\\ now"), "see  now");
  assert.equal(redactReason(undefined), "");
  assert.equal(guardOf(`[${TAG}] refused`), "guard");
  assert.equal(guardOf(`${TAG} blocked the call`), "guard");
  assert.equal(guardOf(undefined), "guard");
  assert.deepEqual(JSON.parse(deliveredLine({ tool_use_id: 5 }, new Date(0))), { v: 1, kind: "delivered", at: "1970-01-01T00:00:00.000Z", id: null });
});

// An fs.promises stub: appendFile always fails; rename answers from the queue, then never settles.
function stub(renames: string[]): { fsp: Fsp; calls: () => number } {
  let calls = 0;
  const fail = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
  const fsp: Fsp = {
    mkdir: async () => undefined,
    appendFile: () => fail("ENOSPC"),
    rename: () => {
      const next = renames[calls++] ?? "hang";
      return next === "ok" ? Promise.resolve() : next === "hang" ? new Promise(() => {}) : fail(next);
    },
  };
  return { fsp, calls: () => calls };
}

test("journalVerdict: a mkdir that never settles is append-timeout, a line that cannot be built is append", async () => {
  const hung = stub([]);
  hung.fsp.mkdir = () => new Promise(() => {});
  const payload = { agent_id: "a1", tool_name: "Bash", tool_input: { command: "git" } };
  assert.equal(await journalVerdict("/home", payload, [{ decision: "deny", reason: "x" }], Date.now() + 50, hung.fsp), "append-timeout");
  const unprintable = { toString: () => { throw new Error("no text"); } } as unknown as string;
  assert.equal(await journalVerdict("/home", payload, [{ decision: "deny", reason: unprintable }], Date.now() + 2_000, stub([]).fsp), "append");
});

test("markCaptureFailed: a rename that is refused for good, times out, or fails without a code is false", async () => {
  const refused = stub(["ENOENT"]);
  assert.equal(await markCaptureFailed("/home", "a1", "append", Date.now() + 2_000, refused.fsp), false);
  assert.equal(refused.calls(), 1);
  const hung = stub(["hang"]);
  assert.equal(await markCaptureFailed("/home", "a1", "append", Date.now() + 200, hung.fsp), false);
  const opaque = stub([]);
  opaque.fsp.rename = () => Promise.reject(new Error("no code"));
  assert.equal(await markCaptureFailed("/home", "a1", "append", Date.now() + 2_000, opaque.fsp), false);
  // A deadline already past tries nothing beyond the marker line.
  const late = stub(["ok"]);
  assert.equal(await markCaptureFailed("/home", "a1", "append", Date.now() - 1, late.fsp), false);
  assert.equal(late.calls(), 0);
});

test("markCaptureFailed: a held journal is retried until the rename succeeds, and not past the deadline", async () => {
  const held = stub(["EBUSY", "EPERM", "ok"]);
  assert.equal(await markCaptureFailed("/home", "a1", "append", Date.now() + 5_000, held.fsp), true);
  assert.equal(held.calls(), 3);
  const short = stub(Array.from({ length: 8 }, () => "EACCES"));
  assert.equal(await markCaptureFailed("/home", "a1", "append", Date.now() + 25, short.fsp), false);
});
