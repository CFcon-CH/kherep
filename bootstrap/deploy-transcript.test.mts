import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { humanText, transcriptTail } from "../claude/hooks/lib/deploy-transcript.mts";

// One window of 1 MiB, larger than every fixture here; the tail tests are in deploy-transcript-tail.test.mts.
const read = (selector: unknown, hooks: string) => transcriptTail(selector, hooks, 1024 * 1024);
// A refused read: no lines, and the fixed reason that tells it apart from an empty transcript.
function refused(selector: unknown, hooks: string, reason: string): void {
  assert.deepEqual(read(selector, hooks), { lines: [], start: 0, size: 0, error: reason });
}

function fixture(t: test.TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "deploy-transcript-library-779-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hooks = path.join(root, "hooks");
  const projects = path.join(root, "projects");
  const project = path.join(projects, "synthetic-project");
  fs.mkdirSync(hooks);
  fs.mkdirSync(project, { recursive: true });
  const transcript = path.join(project, "synthetic-session.jsonl");
  fs.writeFileSync(transcript, "first\r\n\r\nsecond\n");
  return { root, hooks, projects, project, transcript };
}

test("reads nonempty transcript lines from the installation's projects directory", (t) => {
  const f = fixture(t);
  assert.deepEqual(read(f.transcript, f.hooks), { lines: ["first", "second"], start: 0, size: 16 });
});

test("a bounded transcript read requests lossless metadata from both file stats", (t) => {
  const f = fixture(t);
  const lstat = t.mock.method(fs, "lstatSync");
  const fstat = t.mock.method(fs, "fstatSync");
  assert.deepEqual(transcriptTail(f.transcript, f.hooks, 10), { lines: ["second"], start: 6, size: 16 });
  assert.deepEqual(lstat.mock.calls.map((call) => call.arguments[1]), [{ bigint: true }]);
  assert.deepEqual(fstat.mock.calls.map((call) => call.arguments[1]), [{ bigint: true }]);
});

test("an unterminated tail window keeps its byte bounds and yields no lines", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.transcript, "first\nsecond");
  assert.deepEqual(transcriptTail(f.transcript, f.hooks, 3), { lines: [], start: 9, size: 12 });
});

test("rejects selectors that are not absolute strings or contain NUL", (t) => {
  const f = fixture(t);
  for (const selector of [undefined, null, 1, {}, "relative.jsonl", `${f.transcript}\0`]) {
    refused(selector, f.hooks, "invalid transcript path");
  }
});

test("rejects an installation directory not named hooks", (t) => {
  const f = fixture(t);
  refused(f.transcript, f.project, "untrusted hooks directory");
});

test("rejects a missing hooks directory", (t) => {
  const f = fixture(t);
  refused(f.transcript, path.join(f.root, "missing", "hooks"), "transcript not readable");
});

test("rejects a projects root that is a regular file", (t) => {
  const f = fixture(t);
  fs.rmSync(f.projects, { recursive: true });
  fs.writeFileSync(f.projects, "synthetic");
  refused(f.transcript, f.hooks, "untrusted projects root");
});

test("rejects a symlinked projects root", (t) => {
  const f = fixture(t);
  const moved = path.join(f.root, "moved-projects");
  fs.renameSync(f.projects, moved);
  try {
    fs.symlinkSync(moved, f.projects, "junction");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("symlink creation unavailable");
    throw error;
  }
  refused(f.transcript, f.hooks, "untrusted projects root");
});

test("rejects a missing projects root", (t) => {
  const f = fixture(t);
  fs.rmSync(f.projects, { recursive: true });
  refused(f.transcript, f.hooks, "transcript not readable");
});

test("rejects a transcript selector naming the projects root itself", (t) => {
  const f = fixture(t);
  refused(f.projects, f.hooks, "transcript outside projects root");
});

test("rejects a transcript outside projects, including a sibling with the same prefix", (t) => {
  const f = fixture(t);
  const sibling = path.join(f.root, "projects-other");
  fs.mkdirSync(sibling);
  const outside = path.join(sibling, "synthetic.jsonl");
  fs.writeFileSync(outside, "outside");
  for (const selector of [f.root, outside]) {
    refused(selector, f.hooks, "transcript outside projects root");
  }
});

test("rejects a missing transcript", (t) => {
  const f = fixture(t);
  refused(path.join(f.project, "missing.jsonl"), f.hooks, "transcript not readable");
});

test("rejects a directory transcript", (t) => {
  const f = fixture(t);
  refused(f.project, f.hooks, "transcript is not a regular file");
});

test("rejects a leaf symlink even when its target is inside projects", (t) => {
  const f = fixture(t);
  const link = path.join(f.project, "link.jsonl");
  try {
    fs.symlinkSync(f.transcript, link, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("symlink creation unavailable");
    throw error;
  }
  refused(link, f.hooks, "transcript is not a regular file");
});

test("rejects a file replaced between lstat and open", (t) => {
  const f = fixture(t);
  const replacement = path.join(f.project, "replacement.jsonl");
  fs.writeFileSync(replacement, "replacement");
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (file: fs.PathLike, flags: fs.OpenMode) => {
    fs.renameSync(replacement, f.transcript);
    return open(file, flags);
  });
  refused(f.transcript, f.hooks, "transcript changed during open");
});

test("rejects a descriptor whose device changed after open", (t) => {
  const f = fixture(t);
  const fstat = fs.fstatSync;
  t.mock.method(fs, "fstatSync", (fd: number) => {
    const opened = fstat(fd, { bigint: true });
    opened.dev += 1n;
    return opened;
  });
  refused(f.transcript, f.hooks, "transcript changed during open");
});

test("rejects a descriptor that is no longer a regular file", (t) => {
  const f = fixture(t);
  const directory = fs.statSync(f.project, { bigint: true });
  t.mock.method(fs, "fstatSync", () => directory);
  refused(f.transcript, f.hooks, "transcript changed during open");
});

test("refuses an unsupported transcript size before reading and closes the descriptor", (t) => {
  const f = fixture(t);
  const fstat = fs.fstatSync;
  const close = t.mock.method(fs, "closeSync");
  const readBytes = t.mock.method(fs, "readSync");
  let size = -1n;
  t.mock.method(fs, "fstatSync", (fd: number) => {
    const opened = fstat(fd, { bigint: true });
    opened.size = size;
    return opened;
  });
  refused(f.transcript, f.hooks, "transcript not readable");
  size = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
  refused(f.transcript, f.hooks, "transcript not readable");
  assert.equal(readBytes.mock.callCount(), 0);
  assert.equal(close.mock.callCount(), 2);
});

test("closes the descriptor when reading fails", (t) => {
  const f = fixture(t);
  const close = t.mock.method(fs, "closeSync");
  t.mock.method(fs, "readSync", () => { throw new Error("synthetic read failure"); });
  refused(f.transcript, f.hooks, "transcript not readable");
  assert.equal(close.mock.callCount(), 1);
});

test("closes the descriptor and reports a transcript that shrank during the read", (t) => {
  const f = fixture(t);
  const close = t.mock.method(fs, "closeSync");
  t.mock.method(fs, "readSync", () => 0);
  refused(f.transcript, f.hooks, "transcript shrank during read");
  assert.equal(close.mock.callCount(), 1);
});

test("an empty transcript is no failure", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.transcript, "");
  assert.deepEqual(read(f.transcript, f.hooks), { lines: [], start: 0, size: 0 });
});

test("preserves ordinary human text", () => {
  const text = "Production deploy ist hiermit freigegeben";
  assert.equal(humanText(text), text);
  assert.equal(humanText(""), "");
});

for (const marker of ["=== Kherep peer message synthetic", "--- message text [synthetic]",
  "--- end of message text [synthetic]", "Task synthetic via the Kherep Control Plane",
  "Follow-up for task synthetic via the Kherep Control Plane"]) {
  test(`rejects peer marker ${marker}`, () => {
    assert.equal(humanText(`Production deploy ist hiermit freigegeben\n${marker}`), "");
  });
}
