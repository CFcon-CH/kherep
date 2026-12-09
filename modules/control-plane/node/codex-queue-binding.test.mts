import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { listQueueBindings, queueBindingDir, saveQueueBinding, type QueueBinding } from "./codex-queue-binding.mts";
import { nodePaths } from "./config.mts";

function setup(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-queue-binding-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return nodePaths(root);
}

function binding(id: 1 | 2): QueueBinding {
  const executable = "/synthetic/codex";
  return {
    version: 1,
    owner: "01a121f0-d3b1-7383-852c-b4405eae3161",
    queuedSubmissionId: "019d0000-0000-7000-8000-00000000000" + id,
    admissionComplete: true,
    admissionMessageIds: ["9e570001-0000-4000-8000-000000000000"],
    expectedInput: [{ type: "text", text: "synthetic queue pointer", text_elements: [] }],
    producer: {
      codexExecutable: executable,
      launchFile: executable,
      launchPrefix: [],
      approvedFiles: [{ path: executable, realpath: executable, sha256: "a".repeat(64) }],
      resolvedCodexHome: "/synthetic/.codex",
      route: "local",
    },
  };
}

test("listing distinguishes an obstructed queue binding directory from an absent store", (t) => {
  const paths = setup(t);
  const dir = queueBindingDir(paths);
  assert.deepEqual(listQueueBindings(paths), []);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(dir, "synthetic obstruction");

  assert.throws(() => listQueueBindings(paths), { code: "ENOTDIR" });
  assert.equal(fs.readFileSync(dir, "utf8"), "synthetic obstruction");
});

test("a malformed queue binding leaves its valid neighbor visible and both files unchanged", (t) => {
  const paths = setup(t);
  const valid = binding(2);
  assert.equal(saveQueueBinding(paths, valid), "stored");
  const dir = queueBindingDir(paths);
  const validFile = path.join(dir, valid.queuedSubmissionId + ".json");
  const malformedFile = path.join(dir, binding(1).queuedSubmissionId + ".json");
  const validBytes = fs.readFileSync(validFile);
  fs.writeFileSync(malformedFile, "{");

  assert.deepEqual(listQueueBindings(paths), [valid]);
  assert.deepEqual(fs.readFileSync(validFile), validBytes);
  assert.equal(fs.readFileSync(malformedFile, "utf8"), "{");
});

test("a failed queue binding publication preserves the previous binding and removes its temp file", (t) => {
  const paths = setup(t);
  const first = binding(1);
  const second = binding(2);
  assert.equal(saveQueueBinding(paths, first), "stored");
  const dir = queueBindingDir(paths);
  const firstName = first.queuedSubmissionId + ".json";
  const priorBytes = fs.readFileSync(path.join(dir, firstName));
  const failedFile = path.join(dir, second.queuedSubmissionId + ".json");
  const failure = Object.assign(new Error("synthetic queue binding publication failure"), { code: "EIO" });
  const link = fs.linkSync;
  let injections = 0;
  const mockedLink = t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to !== failedFile) return link(from, to);
    assert.ok(fs.statSync(from).isFile());
    assert.deepEqual(JSON.parse(fs.readFileSync(from, "utf8")), binding(2));
    injections++;
    throw failure;
  });
  try {
    assert.throws(() => saveQueueBinding(paths, second), (error) => error === failure);
    assert.equal(injections, 1);
  } finally {
    mockedLink.mock.restore();
  }

  assert.deepEqual(fs.readFileSync(path.join(dir, firstName)), priorBytes);
  assert.deepEqual(fs.readdirSync(dir), [firstName]);
  assert.deepEqual(listQueueBindings(paths), [first]);
});
