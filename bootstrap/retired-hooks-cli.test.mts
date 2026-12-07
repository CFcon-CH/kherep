import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { withoutTypeStrippingWarning } from "../codex/lib/node-warning-fixture.mts";

const cli = path.join(import.meta.dirname, "retired-hooks.mts");

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-retired-hooks-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, ".claude");
  fs.mkdirSync(path.join(home, "hooks"), { recursive: true });
  const settings = path.join(home, "settings.json");
  const invoke = (mode = "dangling") => {
    const result = spawnSync(process.execPath, [cli, mode, settings, home], {
      cwd: root, encoding: "utf8",
      env: { HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
    });
    assert.ifError(result.error);
    return { exit: result.status, stdout: result.stdout, stderr: withoutTypeStrippingWarning(result.stderr, 1) };
  };
  return { home, settings, invoke };
}

test("the dangling hook CLI reports the missing script and returns to clean after it is restored", (t) => {
  const f = fixture(t);
  const present = path.join(f.home, "hooks", "synthetic-present-check.mts");
  const missing = path.join(f.home, "hooks", "synthetic-missing-check.mts");
  const command = `node "${missing}"`;
  const input = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [
    { type: "command", command: `node "${present}"` },
    { type: "command", command },
  ] }] } });
  fs.writeFileSync(present, "");
  fs.writeFileSync(f.settings, input);
  assert.deepEqual(f.invoke(), { exit: 3, stdout: `DANGLING-HOOK PreToolUse ${command}\n`, stderr: "" });

  fs.writeFileSync(missing, "");
  assert.deepEqual(f.invoke(), { exit: 0, stdout: "", stderr: "" });
  assert.equal(fs.readFileSync(f.settings, "utf8"), input);
});

test("the dangling hook CLI refuses malformed settings and an unrecognized command", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.settings, "{");
  const invalid = f.invoke();
  assert.equal(invalid.exit, 1);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /^FATAL: hook check failed: [^\r\n]+\n$/);

  const usage = f.invoke("unknown");
  assert.deepEqual(usage, {
    exit: 1, stdout: "", stderr: "FATAL: hook check failed: usage: dangling <settings.json> <claude-home>\n",
  });
});
