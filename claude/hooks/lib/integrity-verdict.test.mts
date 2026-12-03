#!/usr/bin/env node
// Unit test for integrity-verdict.mts (issue #507, part 2): the three states of
// one hook file, a restore that counts only when measured at the target, and
// the journal append. Every case runs in its own mkdtemp tree; the libs the
// functions call are the real ones, passed in as the hook passes them.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { ABSOLUTE_PATH } from "./denial-journal.mts";
import { syntaxVerdict } from "./hook-syntax.mts";
import { classify, journal, type Repairer, restore } from "./integrity-verdict.mts";
import { writeExact } from "./restore-write.mts";
import { joinPathLike } from "./workspace-scope.mts";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "integrity-verdict-")));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } });
const LIB = { syntaxVerdict, joinPathLike };
const GOOD = "export const ok = 1;\n";
const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");
let seq = 0;

interface Box { home: string; hooks: string; repo: string }

function box(): Box {
  const root = path.join(TMP, `case-${++seq}`).replace(/\\/g, "/");
  const home = `${root}/home/.claude`;
  const repo = `${root}/repo`;
  fs.mkdirSync(`${home}/hooks`, { recursive: true });
  fs.mkdirSync(`${repo}/claude/hooks`, { recursive: true });
  return { home, hooks: `${home}/hooks`, repo };
}

test("classify: a healthy file is OK and keeps its stat", async () => {
  const { hooks } = box();
  fs.writeFileSync(`${hooks}/guard.mts`, GOOD);
  const verdict = await classify(LIB, `${hooks}/guard.mts`, "wired");
  assert.equal(verdict.state, "OK");
  assert.equal(verdict.before?.size, GOOD.length);
});

test("classify: 0 bytes, missing and a syntax error are DEFEKT", async () => {
  const { hooks } = box();
  fs.writeFileSync(`${hooks}/empty.mts`, "");
  fs.writeFileSync(`${hooks}/syntax.mts`, "export const x = ;\n");
  const empty = await classify(LIB, `${hooks}/empty.mts`, "wired");
  assert.equal(empty.state, "DEFEKT");
  assert.match(String(empty.reason), /0 bytes/);
  const missing = await classify(LIB, `${hooks}/missing.mts`, "imported");
  assert.deepEqual(missing, { state: "DEFEKT", reason: "imported but not present on disk" });
  const syntax = await classify(LIB, `${hooks}/syntax.mts`, "wired");
  assert.equal(syntax.state, "DEFEKT");
  assert.match(String(syntax.reason), /rejected by Node's parser/);
});

test("classify: a directory in the file's place is UNGEPRUEFT, not DEFEKT", async () => {
  const { hooks } = box();
  fs.mkdirSync(`${hooks}/dir.mts`);
  assert.deepEqual(await classify(LIB, `${hooks}/dir.mts`, "wired"), { state: "UNGEPRUEFT", reason: "not a regular file" });
});

// The runtime's capability, reduced to a direct write: the coordination itself is tested in hook-runtime-*.test.mts.
const direct = (hooks: string): Repairer => ({
  repair: async (rel, bytes) => {
    const why = writeExact(`${hooks}/${rel}`, bytes, hooks);
    return why ? { proven: false, why } : { proven: true, sha: sha256(Buffer.from(bytes).toString()) };
  },
});

test("restore: proven when the target holds the versioned bytes", async () => {
  const { hooks, repo } = box();
  fs.writeFileSync(`${repo}/claude/hooks/guard.mts`, GOOD);
  fs.writeFileSync(`${hooks}/guard.mts`, "");
  const result = await restore(LIB, direct(hooks), `${hooks}/guard.mts`, "guard.mts", repo);
  assert.deepEqual(result, { proven: true, sha: sha256(GOOD) });
  assert.equal(fs.readFileSync(`${hooks}/guard.mts`, "utf8"), GOOD);
});

test("restore: unproven without the runtime, without a checkout or with a 0-byte source", async () => {
  const { hooks, repo } = box();
  fs.writeFileSync(`${hooks}/guard.mts`, "");
  fs.writeFileSync(`${repo}/claude/hooks/guard.mts`, GOOD);
  assert.match(String((await restore(LIB, null, `${hooks}/guard.mts`, "guard.mts", repo)).why), /not coordinated/);
  assert.equal((await restore(LIB, direct(hooks), `${hooks}/guard.mts`, "guard.mts", "")).proven, false);
  fs.writeFileSync(`${repo}/claude/hooks/guard.mts`, "");
  const result = await restore(LIB, direct(hooks), `${hooks}/guard.mts`, "guard.mts", repo);
  assert.equal(result.proven, false);
  assert.match(String(result.why), /is itself 0 bytes/);
  assert.equal(fs.readFileSync(`${hooks}/guard.mts`, "utf8"), "");
});

// Issue #576: the versioned source is named by its path inside the checkout, never by the checkout's path.
test("restore: the reason names the versioned source relative to the checkout", async () => {
  const { hooks, repo } = box();
  fs.writeFileSync(`${hooks}/guard.mts`, "");
  fs.writeFileSync(`${repo}/claude/hooks/guard.mts`, "");
  const empty = String((await restore(LIB, direct(hooks), `${hooks}/guard.mts`, "guard.mts", repo)).why);
  fs.rmSync(`${repo}/claude/hooks/guard.mts`);
  const absent = String((await restore(LIB, direct(hooks), `${hooks}/guard.mts`, "guard.mts", repo)).why);
  assert.equal(empty, "versioned source claude/hooks/guard.mts is itself 0 bytes");
  assert.equal(absent, "versioned source claude/hooks/guard.mts unreadable (ENOENT)");
  for (const why of [empty, absent]) {
    assert.doesNotMatch(why, ABSOLUTE_PATH, why);
    assert.ok(!why.includes(repo) && !why.includes(TMP), why);
  }
});

test("restore: unproven when the target does not match after the write", async () => {
  const { hooks, repo } = box();
  fs.writeFileSync(`${repo}/claude/hooks/guard.mts`, GOOD);
  fs.writeFileSync(`${hooks}/guard.mts`, "");
  // A runtime that reports success and lands other bytes: the claim is no measurement.
  const lying: Repairer = { repair: async (rel) => { fs.writeFileSync(`${hooks}/${rel}`, "other bytes\n"); return { proven: true }; } };
  const result = await restore(LIB, lying, `${hooks}/guard.mts`, "guard.mts", repo);
  assert.equal(result.proven, false);
  assert.equal(result.sha, sha256("other bytes\n"));
  assert.match(String(result.why), /does not match the versioned source/);
});

test("journal: appends one JSON line per entry", () => {
  const { home } = box();
  journal(home, { file: "a.mts" });
  journal(home, { file: "b.mts" });
  const lines = fs.readFileSync(`${home}/.cache/hook-integrity/incidents.jsonl`, "utf8").trim().split("\n");
  assert.deepEqual(lines.map((line) => JSON.parse(line).file), ["a.mts", "b.mts"]);
});

// Issue #1116: the steps that fail with an error code, or with an error that carries none.
const fault = (code?: string) => Object.assign(new Error("edge fault"), code ? { code } : {});

test("journal: a cache path that cannot be created loses the entry, never the session", () => {
  const { home } = box();
  fs.writeFileSync(`${home}/.cache`, "a file where the cache directory belongs\n");
  assert.doesNotThrow(() => journal(home, { file: "a.mts" }));
  assert.equal(fs.statSync(`${home}/.cache`).isFile(), true);
});

test("classify: a stat or read that fails is UNGEPRUEFT with its code, or unknown", async (t) => {
  const { hooks } = box();
  const file = `${hooks}/guard.mts`;
  fs.writeFileSync(file, GOOD);
  for (const [code, reason] of [["EACCES", "stat failed (EACCES)"], [undefined, "stat failed (unknown)"]] as const) {
    const stat = t.mock.method(fs, "statSync", () => { throw fault(code); });
    assert.deepEqual(await classify(LIB, file, "wired"), { state: "UNGEPRUEFT", reason });
    stat.mock.restore();
  }
  for (const [code, reason] of [["EIO", "unreadable (EIO)"], [undefined, "unreadable (unknown)"]] as const) {
    const read = t.mock.method(fs, "readFileSync", () => { throw fault(code); });
    const verdict = await classify(LIB, file, "wired");
    read.mock.restore();
    assert.equal(verdict.state, "UNGEPRUEFT");
    assert.equal(verdict.reason, reason);
    assert.equal(verdict.before?.size, GOOD.length);
  }
});

test("classify: a syntax check that proves nothing stays UNGEPRUEFT with its detail", async () => {
  const { hooks } = box();
  fs.writeFileSync(`${hooks}/guard.mts`, GOOD);
  const unchecked = { syntaxVerdict: async () => ({ state: "UNGEPRUEFT" as const, detail: "no stripper" }) };
  const verdict = await classify(unchecked, `${hooks}/guard.mts`, "wired");
  assert.equal(verdict.state, "UNGEPRUEFT");
  assert.equal(verdict.reason, "syntax unchecked (no stripper)");
});

test("restore: a target the runtime did not write is unproven, with the read's code", async (t) => {
  const { hooks, repo } = box();
  fs.writeFileSync(`${repo}/claude/hooks/guard.mts`, GOOD);
  const silent: Repairer = { repair: async () => ({ proven: true }) };
  const missing = await restore(LIB, silent, `${hooks}/guard.mts`, "guard.mts", repo);
  assert.deepEqual(missing, { proven: false, why: "target unreadable after the write (ENOENT)" });
  // A runtime that refuses is passed through as it answered.
  const refusing: Repairer = { repair: async () => ({ proven: false, why: "runtime refused" }) };
  assert.deepEqual(await restore(LIB, refusing, `${hooks}/guard.mts`, "guard.mts", repo), { proven: false, why: "runtime refused" });
  // A read that fails without a code, first of the source, then of the target.
  const realRead = fs.readFileSync;
  const always = t.mock.method(fs, "readFileSync", () => { throw fault(); });
  assert.deepEqual(await restore(LIB, silent, `${hooks}/guard.mts`, "guard.mts", repo),
    { proven: false, why: "versioned source claude/hooks/guard.mts unreadable (unknown)" });
  always.mock.restore();
  t.mock.method(fs, "readFileSync", (file: string, ...rest: unknown[]) => {
    if (file.startsWith(hooks)) throw fault();
    return Reflect.apply(realRead, fs, [file, ...rest]);
  });
  assert.deepEqual(await restore(LIB, silent, `${hooks}/guard.mts`, "guard.mts", repo),
    { proven: false, why: "target unreadable after the write (unknown)" });
});
