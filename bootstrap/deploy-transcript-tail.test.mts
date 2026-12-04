// Issue #1144: deploy-guard reads only the tail of its transcript. The window grows from a
// first size up to a cap; the last user-role row decides, and past the cap or on a failed
// read nothing approves. The small windows here stand in for the 1 MiB / 64 MiB defaults.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { lastUserText, transcriptTail } from "../claude/hooks/lib/deploy-transcript.mts";

const APPROVAL = "Production deploy ist hiermit freigegeben";
const user = (content: unknown): string => JSON.stringify({ message: { role: "user", content } });
const assistant = (text: string): string => JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text }] } });

function fixture(t: test.TestContext, rows: string[]) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "deploy-transcript-tail-1144-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hooks = path.join(root, "hooks");
  const project = path.join(root, "projects", "synthetic-project");
  fs.mkdirSync(hooks);
  fs.mkdirSync(project, { recursive: true });
  const transcript = path.join(project, "synthetic-session.jsonl");
  fs.writeFileSync(transcript, rows.map((row) => `${row}\n`).join(""));
  return { hooks, transcript };
}

test("a transcript larger than the window yields the last user row inside it", (t) => {
  const f = fixture(t, [user("an older message"), ...Array.from({ length: 50 }, (_, i) => assistant(`step ${i}`)), user(APPROVAL), assistant("deploying")]);
  const tail = transcriptTail(f.transcript, f.hooks, 256);
  assert.ok(tail.start > 0 && tail.error === undefined);
  assert.ok(tail.lines.length < 10, "only the window is decoded");
  assert.deepEqual(lastUserText(f.transcript, f.hooks, 256, 4096), { text: APPROVAL });
});

test("an approval only in an older user row approves nothing when a newer user row has none", (t) => {
  const f = fixture(t, [user(APPROVAL), ...Array.from({ length: 50 }, (_, i) => assistant(`step ${i}`)), user("look at the logs first")]);
  assert.deepEqual(lastUserText(f.transcript, f.hooks, 128, 64 * 1024), { text: "look at the logs first" });
  const f2 = fixture(t, [user(APPROVAL), ...Array.from({ length: 50 }, (_, i) => assistant(`step ${i}`)), user([{ type: "tool_result", content: APPROVAL }])]);
  assert.deepEqual(lastUserText(f2.transcript, f2.hooks, 128, 64 * 1024), { text: "" });
});

test("a user row larger than the first window is found after the window grows", (t) => {
  const big = `${APPROVAL} ${"x".repeat(3000)}`;
  const f = fixture(t, [assistant("before"), user(big), assistant("after")]);
  assert.deepEqual(transcriptTail(f.transcript, f.hooks, 64).lines, [], "the first window holds no complete line");
  assert.deepEqual(lastUserText(f.transcript, f.hooks, 64, 64 * 1024), { text: big });
});

test("a user row larger than the cap fails closed with a reason", (t) => {
  const f = fixture(t, [user(APPROVAL), user(`${APPROVAL} ${"x".repeat(5000)}`), assistant("after")]);
  assert.deepEqual(lastUserText(f.transcript, f.hooks, 64, 1024), { text: "", error: "no user message within the last 1024 bytes" });
});

test("a window reaching the start of a transcript without user rows is no failure", (t) => {
  const f = fixture(t, [assistant("one"), "{not json", assistant("two")]);
  assert.deepEqual(lastUserText(f.transcript, f.hooks, 16, 1024 * 1024), { text: "" });
});

test("a failed read stays a failure, never an empty transcript", (t) => {
  const f = fixture(t, [user(APPROVAL)]);
  assert.deepEqual(lastUserText(path.join(path.dirname(f.transcript), "missing.jsonl"), f.hooks), { text: "", error: "transcript not readable" });
  assert.deepEqual(lastUserText(undefined, f.hooks), { text: "", error: "invalid transcript path" });
});

test("a multibyte character split at the window start is dropped with its partial line", (t) => {
  const latest = user("Ölprüfung: Produktion freigegeben – 日本語");
  const f = fixture(t, [user("ä".repeat(400)), latest]);
  const size = fs.statSync(f.transcript).size;
  // The window starts 101 bytes into the first row, in the middle of a two-byte "ä".
  const window = size - (`{"message":{"role":"user","content":"`.length + 101);
  const tail = transcriptTail(f.transcript, f.hooks, window);
  assert.deepEqual(tail.lines, [latest]);
  assert.doesNotMatch(tail.lines.join(""), /�/);
  assert.equal(lastUserText(f.transcript, f.hooks, window, window).text, "Ölprüfung: Produktion freigegeben – 日本語");
});

// A 200 MB transcript of realistic rows, through the real hook from a temporary home.
// The tail path reads one window; the no-user-row path reads and parses every window up
// to the 64 MiB cap. Both stay far below the dispatcher's 10 s timeout.
test("the hook decides on a 200 MB transcript well under the 10 s dispatcher timeout", { timeout: 120_000 }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-transcript-large-1144-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.resolve(import.meta.dirname, "../claude/hooks");
  for (const relative of ["deploy-guard.mts", "lib/git-push-match.mts", "lib/forge-match.mts", "lib/deploy-transcript.mts", "lib/tool-event-shape.mts", "lib/tool-event-contract.mts"]) {
    fs.mkdirSync(path.dirname(path.join(root, "hooks", relative)), { recursive: true });
    fs.copyFileSync(path.join(source, relative), path.join(root, "hooks", relative));
  }
  const project = path.join(root, "projects", "synthetic-project");
  fs.mkdirSync(project, { recursive: true });
  const transcript = path.join(project, "large.jsonl");
  let chunk = "";
  for (let i = 0; chunk.length < 1024 * 1024; i++) chunk += `${assistant(`synthetic step ${i} ${"lorem ipsum ".repeat(80)}`)}\n`;
  const fd = fs.openSync(transcript, "w");
  try {
    fs.writeSync(fd, `${user(APPROVAL)}\n`);
    for (let written = 0; written < 200 * 1024 * 1024; written += chunk.length) fs.writeSync(fd, chunk);
  } finally { fs.closeSync(fd); }
  const run = (): { status: number | null; stderr: string; ms: number } => {
    const began = performance.now();
    const result = spawnSync(process.execPath, [path.join(root, "hooks", "deploy-guard.mts")], { encoding: "utf8", timeout: 10_000,
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "forge deploy -e production" }, transcript_path: transcript }) });
    return { status: result.status, stderr: result.stderr, ms: Math.round(performance.now() - began) };
  };

  const capped = run();
  assert.equal(capped.status, 2, capped.stderr);
  assert.match(capped.stderr, /latest user message could not be read \(no user message within the last 67108864 bytes\)/);
  fs.appendFileSync(transcript, `${user(APPROVAL)}\n${assistant("deploying")}\n`);
  const tail = run();
  assert.equal(tail.status, 0, tail.stderr);
  t.diagnostic(`${fs.statSync(transcript).size} bytes: no user row in the cap ${capped.ms} ms, user row at the tail ${tail.ms} ms`);
  assert.ok(capped.ms < 5_000 && tail.ms < 5_000, `capped ${capped.ms} ms, tail ${tail.ms} ms`);
});
