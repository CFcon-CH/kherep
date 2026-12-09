import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  advanceForkAttempt, claimForkAttempt, forkAttempts, forkAttemptsPath, readForkAttempt, recoverForkAttemptsAtStart,
  type ForkAttempt, type ForkClaim,
} from "./codex-fork-attempts.mts";
import { nodePaths, type NodePaths } from "./config.mts";

const OWNER = "01a0db74-0000-7000-8000-000000000001";
const NOW = 1_800_000_000_000;
const message = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const claim = (n: number): ForkClaim => ({ owner: OWNER, messageId: message(n), attemptedAt: NOW, policyFingerprint: "a".repeat(64),
  producer: { route: "local", file: "/synthetic/codex" } });

function setup(t: test.TestContext): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-fork-attempts-startup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return nodePaths(root);
}

test("startup marks stored launching and running attempts uncertain and logs successful recovery", (t) => {
  const paths = setup(t);
  const launching = claimForkAttempt(paths, claim(1));
  assert.ok(launching);
  assert.ok(claimForkAttempt(paths, claim(2)));
  const running = advanceForkAttempt(paths, OWNER, message(2), "launching", "running", { forkId: "synthetic-fork" }, NOW + 1);
  assert.ok(claimForkAttempt(paths, claim(3)));
  const failed = advanceForkAttempt(paths, OWNER, message(3), "launching", "failed", {}, NOW + 1);
  const messages: string[] = [];
  const startedAt = NOW + 2;

  recoverForkAttemptsAtStart(paths, startedAt, (line) => messages.push(line));

  assert.deepEqual(forkAttempts(paths, OWNER), [
    { ...launching, state: "uncertain", reason: "helper-exit", updatedAt: startedAt },
    { ...running, state: "uncertain", reason: "helper-exit", updatedAt: startedAt },
    failed,
  ]);
  assert.deepEqual(messages, ["kherep-node: 2 Codex fork attempts marked uncertain; 0 owners unreadable"]);
});

test("startup logs a recovery failure once when the attempts root is obstructed", (t) => {
  const paths = setup(t);
  const root = path.dirname(forkAttemptsPath(paths, OWNER));
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(root, "synthetic obstruction");
  const messages: string[] = [];

  recoverForkAttemptsAtStart(paths, NOW, (line) => messages.push(line));

  assert.equal(messages.length, 1);
  assert.ok(messages[0].startsWith("kherep-node: Codex fork attempt recovery failed: "));
  assert.equal(fs.readFileSync(root, "utf8"), "synthetic obstruction");
  assert.deepEqual(fs.readdirSync(paths.dir), [path.basename(root)]);
});

test("a failed attempt publication preserves the previous claim and removes its temp file", (t) => {
  const paths = setup(t);
  const first = claimForkAttempt(paths, claim(1));
  assert.ok(first);
  const dir = forkAttemptsPath(paths, OWNER);
  const firstName = message(1) + ".json";
  const priorBytes = fs.readFileSync(path.join(dir, firstName));
  const failedFile = path.join(dir, message(2) + ".json");
  const failure = Object.assign(new Error("synthetic fork attempt publication failure"), { code: "EIO" });
  const link = fs.linkSync;
  let injections = 0;
  const mockedLink = t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to !== failedFile) return link(from, to);
    assert.ok(fs.statSync(from).isFile());
    const { attemptId, ...staged } = JSON.parse(fs.readFileSync(from, "utf8")) as ForkAttempt;
    assert.match(attemptId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const expected: Omit<ForkAttempt, "attemptId"> = { version: 1, ...claim(2), state: "launching", updatedAt: NOW };
    assert.deepEqual(staged, expected);
    injections++;
    throw failure;
  });
  try {
    assert.throws(() => claimForkAttempt(paths, claim(2)), (error) => error === failure);
    assert.equal(injections, 1);
  } finally {
    mockedLink.mock.restore();
  }

  assert.deepEqual(fs.readFileSync(path.join(dir, firstName)), priorBytes);
  assert.deepEqual(fs.readdirSync(dir), [firstName]);
  assert.equal(readForkAttempt(paths, OWNER, message(2)), null);
});
