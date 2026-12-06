import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { prune, stateDir } from "./obs-handback-state.mts";
import { bindRun, consumeRuns, stageRunResult } from "./obs-run-binding.mts";

const SESSION = "synthetic-session";
const CHILD = "synthetic-child";
const TOOL_USE = "toolu_result";
const HIT = "OBS-RESULT: wrote 1 11\n11 finding=1 evidence=assumed Build passed";
const CACHE_WARNING = "Kherep obs-promotion: the child result cache is unavailable; check the handback by hand.";
const UNBOUND = "Kherep obs-promotion: a child result could not be matched to its Agent dispatch; check the handback by hand.";
const fault = () => Object.assign(new Error("synthetic cache operation failed"), { code: "EIO" });

function boundHome(t: test.TestContext): string {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "obs-run-cov-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(bindRun(home, SESSION, CHILD, "toolu_agent", { measured: [1], findings: 1 }), true);
  return home;
}

function stage(home: string, message = HIT): string | null {
  return stageRunResult(home, SESSION, CHILD, message, TOOL_USE);
}

function receiptPath(home: string): string {
  const dir = stateDir(home);
  const name = fs.readdirSync(dir).find(file => file.endsWith(".result"));
  assert.ok(name, "the synthetic result has been published");
  return path.join(dir, name);
}

test("a receipt publication error warns and leaves the run available for retry", (t) => {
  const home = boundHome(t);
  const dir = stateDir(home);
  const before = fs.readdirSync(dir);
  const link = fs.linkSync;
  const mock = t.mock.method(fs, "linkSync", (existing: fs.PathLike, target: fs.PathLike) => {
    if (typeof target === "string" && path.dirname(target) === dir && target.endsWith(".result")) throw fault();
    return link(existing, target);
  });
  try {
    assert.equal(stage(home), UNBOUND);
  } finally {
    mock.mock.restore();
  }
  assert.deepEqual(fs.readdirSync(dir), before, "the unpublished temporary receipt was removed");
  assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [] });
  assert.equal(stage(home), null);
  assert.deepEqual(consumeRuns(home, SESSION), { hits: ["11"], warnings: [] });
  assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [] });
});

test("failed temporary cleanup preserves the published result and leaves an ignorable file for prune", (t) => {
  const home = boundHome(t);
  const dir = stateDir(home);
  let leftover: string | undefined;
  const unlink = fs.unlinkSync;
  const mock = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
    if (typeof target === "string" && path.dirname(target) === dir && /\.result\.\d+\.[0-9a-f]+\.tmp$/.test(target)) {
      leftover = target;
      throw fault();
    }
    return unlink(target);
  });
  try {
    assert.equal(stage(home), null);
  } finally {
    mock.mock.restore();
  }
  assert.ok(leftover);
  assert.ok(fs.existsSync(leftover));
  assert.deepEqual(consumeRuns(home, SESSION), { hits: ["11"], warnings: [] });
  assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [] });
  const received = receiptPath(home);
  // Both names are links to the same bytes and share the mtime.
  fs.utimesSync(leftover, new Date(0), new Date(0));
  prune(home);
  assert.equal(fs.existsSync(leftover), false);
  assert.equal(fs.existsSync(received), false, "the published link is also past retention");
});

test("an unreadable marker status warns once without consuming the receipt", (t) => {
  const home = boundHome(t);
  assert.equal(stage(home), null);
  const consumed = receiptPath(home).replace(/\.result$/, ".consumed");
  const stat = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
    if (args[0] === consumed) throw fault();
    return stat(...args);
  });
  try {
    assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [UNBOUND] });
    assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [] });
  } finally {
    mock.mock.restore();
  }
  assert.equal(fs.existsSync(consumed), false);
  assert.deepEqual(consumeRuns(home, SESSION), { hits: ["11"], warnings: [] });
});

test("a competing claim stays quiet when the receipt was already taken", (t) => {
  const home = boundHome(t);
  assert.equal(stage(home), null);
  const consumed = receiptPath(home).replace(/\.result$/, ".consumed");
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (file === consumed && flags === "wx") fs.closeSync(open(file, flags, mode));
    return open(file, flags, mode);
  });
  try {
    assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [] });
  } finally {
    mock.mock.restore();
  }
  assert.ok(fs.existsSync(consumed));
  assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [] });
});

test("an unconfirmed claim close warns and never schedules a promotion", (t) => {
  const home = boundHome(t);
  assert.equal(stage(home), null);
  const consumed = receiptPath(home).replace(/\.result$/, ".consumed");
  const open = fs.openSync, close = fs.closeSync;
  let claimedDescriptor: number | undefined;
  const opening = t.mock.method(fs, "openSync", (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    const fd = open(file, flags, mode);
    if (file === consumed && flags === "wx") claimedDescriptor = fd;
    return fd;
  });
  const closing = t.mock.method(fs, "closeSync", (fd: number) => {
    close(fd);
    if (fd === claimedDescriptor) {
      claimedDescriptor = undefined;
      throw fault();
    }
  });
  try {
    assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [CACHE_WARNING] });
  } finally {
    closing.mock.restore();
    opening.mock.restore();
  }
  assert.ok(fs.existsSync(consumed), "the claim file actually was created");
  assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [] });
});

test("a conflicting handback published during the claim suppresses promotion", (t) => {
  const home = boundHome(t);
  assert.equal(stage(home), null);
  const receipt = receiptPath(home);
  const consumed = receipt.replace(/\.result$/, ".consumed");
  const open = fs.openSync;
  let conflict: string | null | undefined;
  const mock = t.mock.method(fs, "openSync", (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    const fd = open(file, flags, mode);
    if (file === consumed && flags === "wx") conflict = stage(home, HIT.replace("evidence=assumed", "evidence=confirmed"));
    return fd;
  });
  try {
    assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [UNBOUND] });
  } finally {
    mock.mock.restore();
  }
  assert.equal(conflict, UNBOUND);
  assert.ok(fs.existsSync(receipt.replace(/\.result$/, ".conflict")));
  assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [] });
});

test("malformed, mismatched or incomplete persisted receipt keys never schedule promotion", (t) => {
  for (const record of ["\n11:1:assumed", "invalid key\n11:1:assumed", "toolu_other\n11:1:assumed", TOOL_USE]) {
    const home = boundHome(t);
    assert.equal(stage(home), null);
    const receipt = receiptPath(home);
    fs.writeFileSync(receipt, record);
    assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [UNBOUND] });
    assert.equal(fs.existsSync(receipt.replace(/\.result$/, ".consumed")), false);
    assert.deepEqual(consumeRuns(home, SESSION), { hits: [], warnings: [] });
  }
});

test("a page with no finding round-trips without joining a measured finding", (t) => {
  const home = boundHome(t);
  const result = "OBS-RESULT: wrote 2 11,12\n11 finding=1 evidence=assumed Build passed\n12 finding=- evidence=assumed Unrelated";
  assert.equal(stage(home, result), null);
  assert.deepEqual(consumeRuns(home, SESSION), { hits: ["11"], warnings: [] });
});
