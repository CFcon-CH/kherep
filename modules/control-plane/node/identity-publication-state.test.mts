import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { nodePaths } from "./config.mts";
import { prepareIdentityPublication } from "./identity-publication-state.mts";
import { pinIdentityStateRoot } from "./identity-state-path.mts";

function fixture(t: test.TestContext) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "identity-state-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const paths = nodePaths(scratch);
  fs.mkdirSync(paths.dir);
  return paths;
}

test("a supplied but invalid generation does not initialize local identity", t => {
  const paths = fixture(t);
  assert.throws(() => prepareIdentityPublication(paths, 0, true), { message: "identity-watermark-invalid" });
  assert.deepEqual(fs.readdirSync(paths.dir), []);
});

test("oversized or non-file liveness state refuses before touching the valid projection", t => {
  const paths = fixture(t);
  const ledger = path.join(paths.dir, "session-liveness.json");
  const projection = '{"sessions":[],"generation":5}';
  fs.writeFileSync(paths.sessions, projection);
  const bytes = Buffer.alloc(512 * 1024 + 1);
  fs.writeFileSync(ledger, bytes);
  const invalid = { message: "identity-local-state-invalid" };
  assert.throws(() => prepareIdentityPublication(paths, 41, true), invalid);
  assert.deepEqual(fs.readFileSync(ledger), bytes);

  fs.unlinkSync(ledger);
  fs.mkdirSync(ledger);
  assert.throws(() => prepareIdentityPublication(paths, 41, true), invalid);
  assert.deepEqual(fs.readdirSync(ledger), []);
  assert.equal(fs.readFileSync(paths.sessions, "utf8"), projection);
  assert.deepEqual(fs.readdirSync(paths.dir).sort(), ["session-liveness.json", "sessions.json"]);
});

test("invalid saved projections stay byte-identical and differentiate unavailable and confirmed watermark", t => {
  const paths = fixture(t);
  for (const bytes of [
    "null", "[]", '{"generation":5}', '{"sessions":[null]}', '{"sessions":[{}]}',
    '{"sessions":[],"generation":null}', '{"sessions":[],"generation":0}',
  ]) {
    fs.writeFileSync(paths.sessions, bytes);
    assert.throws(() => prepareIdentityPublication(paths, undefined, true), { message: "identity-watermark-unavailable" });
    assert.throws(() => prepareIdentityPublication(paths, 41, true), { message: "identity-local-state-invalid" });
    assert.equal(fs.readFileSync(paths.sessions, "utf8"), bytes);
    assert.deepEqual(fs.readdirSync(paths.dir), ["sessions.json"]);
  }
});

test("a conflicting archive cannot be replaced to qualify blank ledger recovery", t => {
  const paths = fixture(t);
  const root = pinIdentityStateRoot(paths.dir);
  const bytes = Buffer.from(" \n");
  const ledger = root.file("ledger").current();
  const digest = createHash("sha256").update(bytes).digest("hex");
  const archive = root.archive("ledger", digest).current();
  fs.writeFileSync(ledger, bytes);
  fs.writeFileSync(archive, "different backup");
  assert.throws(() => prepareIdentityPublication(paths, 41, true, root), { message: "identity-local-state-invalid" });
  assert.deepEqual(fs.readFileSync(ledger), bytes);
  assert.equal(fs.readFileSync(archive, "utf8"), "different backup");
  assert.equal(fs.existsSync(paths.sessions), false);
});
