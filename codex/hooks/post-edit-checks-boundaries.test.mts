import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { syntheticHookHome } from "./coverage-boundaries.fixture.mts";
import { copyAdapter, copySource } from "./hook-adapter.fixture.mts";

function fixture(t: TestContext) {
  const { home, env } = syntheticHookHome(t, "post-edit-output-boundaries-");
  const hooks = path.join(home, "hooks");
  const workspace = path.join(home, "workspace");
  for (const folder of [hooks, workspace]) fs.mkdirSync(folder);
  const entry = path.join(hooks, "post-edit-checks.mts");
  for (const name of ["post-edit-checks.mts", "post-edit-tool-calls.mts", "research-exec-parser.mts"]) {
    copySource(name, path.join(hooks, name));
  }
  copyAdapter(hooks);
  const payload = {
    hook_event_name: "PostToolUse", tool_name: "apply_patch", cwd: workspace,
    tool_input: "*** Begin Patch\n*** Update File: fixture.md\n@@\n-old\n+new\n*** End Patch",
  };
  const watchers = ["manifest-watch", "loc-watch", "umlaut-translit-watch", "simplify-nudge"];
  const output = (name: string, text: string) =>
    fs.writeFileSync(path.join(hooks, name + ".mts"), `process.stdout.write(${JSON.stringify(text)});\n`);
  for (const name of watchers) output(name, "");
  const run = (input = JSON.stringify(payload)) => {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", entry],
      { input, env, encoding: "utf8", timeout: 12_000, windowsHide: true });
    assert.ifError(result.error);
    return result;
  };
  return { run, output };
}

test("post-edit aggregation carries a message-only watcher result alongside plain text and silence", (t) => {
  const f = fixture(t);
  f.output("manifest-watch", JSON.stringify({ systemMessage: "synthetic manifest notice" }));
  f.output("umlaut-translit-watch", "synthetic text finding\n");
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "synthetic manifest notice\nsynthetic text finding" },
    systemMessage: "synthetic manifest notice",
  });
});

test("post-edit refuses structured watcher output with no finding and distinguishes empty success", (t) => {
  const f = fixture(t);
  const quiet = f.run();
  assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, "", ""]);
  f.output("manifest-watch", "synthetic earlier result");
  f.output("loc-watch", JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse" } }));
  const failed = f.run();
  assert.deepEqual([failed.status, failed.stdout, failed.stderr],
    [1, "", "loc-watch.mts returned structured output without a finding\n"]);
});

test("post-edit malformed input exits before watcher output", (t) => {
  const f = fixture(t);
  f.output("manifest-watch", "synthetic watcher ran");
  const failed = f.run("{");
  assert.deepEqual([failed.status, failed.stdout, failed.stderr], [1, "", "post-edit-checks received malformed JSON input\n"]);
});
