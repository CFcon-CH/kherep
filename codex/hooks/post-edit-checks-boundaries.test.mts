import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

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
  const writeWatcher = (name: string, script: string) =>
    fs.writeFileSync(path.join(hooks, name + ".mts"), script);
  const output = (name: string, text: string) =>
    writeWatcher(name, "process.stdout.write(" + JSON.stringify(text) + ");\n");
  for (const name of watchers) output(name, "");
  const invoke = (args: string[], input: string) => {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...args],
      { input, env, encoding: "utf8", timeout: 12_000, windowsHide: true });
    assert.ifError(result.error);
    return result;
  };
  const run = (input = JSON.stringify(payload)) => invoke([entry], input);
  return { run, invoke, output, writeWatcher, entry, hooks };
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


test("post-edit stops when a watcher exceeds its stdout buffer", (t) => {
  const f = fixture(t);
  f.output("manifest-watch", "synthetic earlier finding");
  f.writeWatcher("loc-watch", 'process.stdout.write("x".repeat(2 * 1024 * 1024));\n');
  f.writeWatcher("umlaut-translit-watch",
    'import fs from "node:fs"; fs.writeFileSync(new URL("./later-ran", import.meta.url), "ran");\n');

  const failed = f.run();
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout.length, 0);
  assert.ok(failed.stderr.startsWith("loc-watch.mts could not start: "));
  assert.ok(/\bENOBUFS\b/.test(failed.stderr));
  assert.equal(fs.existsSync(path.join(f.hooks, "later-ran")), false);
});

test("post-edit exposes its planner without running as an imported module", (t) => {
  const f = fixture(t);
  const missing = path.join(f.hooks, "missing-entry.mts");
  assert.equal(fs.existsSync(missing), false);
  const payload = { tool_name: "apply_patch", tool_input: "synthetic edit without a file path" };
  const expected = [{ ...payload, tool_name: "Edit" }];
  const program = [
    "const { planPostEditPayloads } = await import(" + JSON.stringify(pathToFileURL(f.entry).href) + ");",
    "const plan = planPostEditPayloads(" + JSON.stringify(payload) + ");",
    "process.stdout.write(JSON.stringify([process.argv[1] ?? null, plan]));",
  ].join("\n");

  for (const argument of [null, missing]) {
    const args = argument === null ? [] : [argument];
    const result = f.invoke(["--input-type=module", "--eval", program, "--", ...args], "{");
    assert.equal(result.status, 0);
    assert.equal(result.stderr.length, 0);
    assert.deepEqual(JSON.parse(result.stdout), [argument, expected]);
  }
});
