import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { nodePaths } from "./config.mts";
import { claimIdentityPublisher, withIdentityPublicationWriter } from "./identity-publication-writer.mts";
import { pinIdentityStateRoot } from "./identity-state-path.mts";

function fixture(t: test.TestContext) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "identity-writer-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const paths = nodePaths(scratch);
  fs.mkdirSync(paths.dir);
  return { paths, root: pinIdentityStateRoot(paths.dir) };
}

test("a nested same-root publisher retains the outer lease until the original writer returns", t => {
  const { paths, root } = fixture(t);
  const owner = root.file("owner").current();
  const publisher = withIdentityPublicationWriter(paths, () => {
    const original = fs.readFileSync(owner);
    const matching = claimIdentityPublisher(paths);
    matching.assertCurrent();
    assert.deepEqual(fs.readFileSync(owner), original);
    return matching;
  }, root);
  assert.equal(fs.existsSync(owner), false);
  publisher.assertCurrent();
  publisher.release();
  assert.deepEqual(fs.readdirSync(paths.dir), []);
});

test("an unreadable owner record refuses the writer and a throwing writer releases its own lease", t => {
  const { paths, root } = fixture(t);
  const owner = root.file("owner").current();
  fs.writeFileSync(owner, "invalid owner record");
  let calls = 0;
  assert.throws(() => withIdentityPublicationWriter(paths, () => { calls++; }, root),
    { message: "identity-publication-writer-unavailable" });
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(owner, "utf8"), "invalid owner record");

  fs.unlinkSync(owner);
  const refusal = new Error("fixture write refusal");
  assert.throws(() => withIdentityPublicationWriter(paths, () => { throw refusal; }, root), error => error === refusal);
  assert.equal(fs.existsSync(owner), false);
  assert.equal(withIdentityPublicationWriter(paths, () => "reacquired", root), "reacquired");
});

test("a changed claim cannot authorize the former publisher or be deleted by its release", t => {
  const { paths, root } = fixture(t);
  const claim = root.file("publisher").current();
  const former = claimIdentityPublisher(paths);
  fs.writeFileSync(claim, '{"claim":false}');
  assert.throws(() => former.assertCurrent(), { message: "identity-publisher-superseded" });
  former.release();
  assert.equal(fs.readFileSync(claim, "utf8"), '{"claim":false}');

  const oversized = "x".repeat(257);
  fs.writeFileSync(claim, oversized);
  assert.throws(() => former.assertCurrent(), { message: "identity-publication-writer-unavailable" });
  assert.throws(() => former.release(), { message: "identity-publication-writer-unavailable" });
  assert.equal(fs.readFileSync(claim, "utf8"), oversized);
});
