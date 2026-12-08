import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { nodePaths, type NodeConfig } from "./config.mts";
import { generateIdentity } from "./identity.mts";
import { pinIdentityStateRoot } from "./identity-state-path.mts";
import { DEFAULT_POLICY } from "./policy.mts";
import { labelsFile, prepareEnrollmentLabels, readBindingView } from "./session-labels.mts";

function fixture(t: test.TestContext) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "labels-enrollment-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const paths = nodePaths(scratch);
  fs.mkdirSync(paths.dir);
  fs.writeFileSync(paths.policy, JSON.stringify(DEFAULT_POLICY));
  const config: NodeConfig = {
    version: 1, controlUrl: "https://control.example.invalid", nodeId: "00000000-0000-4000-8000-0000000000bb",
    name: "synthetic", publicKey: generateIdentity().publicKey, privateKeyFile: paths.privateKey,
    policyFile: paths.policy, enrolledAt: new Date(0).toISOString(),
  };
  return { paths, config };
}

test("enrollment label preparation leaves a pre-existing projection witness unchanged", t => {
  const { paths, config } = fixture(t);
  const previous = '{"sessions":[],"labelBindingEpoch":"00000000-0000-4000-8000-0000000000aa"}';
  fs.writeFileSync(paths.sessions, previous);
  prepareEnrollmentLabels(paths, config);
  assert.equal(fs.readFileSync(paths.sessions, "utf8"), previous);
  assert.equal(fs.existsSync(labelsFile(paths)), false);
  assert.equal(readBindingView(paths, 42).status, "history-unavailable");
});

test("enrollment label readback refuses when the scoped policy changes after publication", t => {
  const { paths, config } = fixture(t);
  const labels = pinIdentityStateRoot(paths.dir).file("labels", labelsFile(paths)).current();
  const updated = JSON.stringify(DEFAULT_POLICY, null, 2);
  const read = fs.readFileSync;
  let changed = false;
  t.mock.method(fs, "readFileSync", ((file: unknown, ...args: unknown[]) => {
    const result = Reflect.apply(read, fs, [file, ...args]);
    if (file === labels && !changed) {
      changed = true;
      fs.writeFileSync(paths.policy, updated);
    }
    return result;
  }) as typeof fs.readFileSync);
  assert.throws(() => prepareEnrollmentLabels(paths, config), { message: "identity-local-state-invalid" });
  assert.equal(changed, true);
  assert.equal(read(paths.policy, "utf8"), updated);
  assert.deepEqual(JSON.parse(read(paths.sessions, "utf8")).sessions, []);
  assert.equal(fs.existsSync(paths.config), false);
  assert.equal(readBindingView(paths, 42).status, "history-unavailable");
});
