import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { decide } from "./obs-agent-bind.mts";
import { stateDir } from "./lib/obs-handback-state.mts";

test("an array Agent envelope or tool input leaves the observation cache untouched", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "obs-agent-cov-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const value of [[], { hook_event_name: "PostToolUse", tool_name: "Agent", tool_input: [] }]) {
    assert.equal(decide(value, home), null);
  }
  assert.equal(fs.existsSync(stateDir(home)), false);
});

test("importing the Agent binder without a runnable launcher does not consume stdin", (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "obs-agent-import-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const script = `
    import assert from "node:assert/strict";
    import { pathToFileURL } from "node:url";
    const launcher = process.env.OBS_AGENT_TEST_LAUNCHER;
    assert.deepEqual(process.argv.slice(1), launcher === undefined ? [] : [launcher]);
    const { decide } = await import(pathToFileURL(process.env.OBS_AGENT_TEST_MODULE).href);
    assert.equal(typeof decide, "function");
  `;
  for (const launcher of [undefined, path.join(home, "removed-launcher.mts")]) {
    const args = ["--disable-warning=ExperimentalWarning", "--input-type=module", "--eval", script];
    if (launcher) args.push("--", launcher);
    const child = spawnSync(process.execPath, args, {
      cwd: home, input: "synthetic malformed hook input", encoding: "utf8", windowsHide: true,
      env: { SYSTEMROOT: process.env.SYSTEMROOT, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        OBS_AGENT_TEST_MODULE: path.join(import.meta.dirname, "obs-agent-bind.mts"), OBS_AGENT_TEST_LAUNCHER: launcher },
    });
    assert.ifError(child.error);
    assert.deepEqual([child.status, child.stdout, child.stderr], [0, "", ""], launcher ?? "argv has no launcher");
  }
  assert.equal(fs.existsSync(stateDir(home)), false);
});
