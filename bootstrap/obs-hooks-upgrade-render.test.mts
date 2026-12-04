// Issue #555. An upgrade renders the new settings template over the settings
// the previous template produced. Until issue #568 the merge identified a hook
// by every field but its command, so a changed field such as a timeout on an
// existing entry kept the old entry next to the new one, and two
// obs-result-check instances would have raced over the same handback record;
// managed-hook-upgrade-render.test.mts now covers that replace rule. The
// previous template is this one without the SubagentHandback PostToolUse group
// and the Agent PostToolUse bind reader, without the SubagentHandback gate, with the
// SubagentStop entry as main carried it before #555. The host cases of the gate
// group (an operator's hook in it, a colliding dispatcher, rollback) live in
// obs-handback-gate-upgrade.test.mts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { declareCopy } from "./coverage-copy-fixture.mts";
import { renderSettings } from "./render-profile.mts";

interface Hook { command?: string; [key: string]: unknown }
interface Group { matcher?: string; hooks: Hook[] }
type Hooks = Record<string, Group[]>;

const SOURCE = path.join(import.meta.dirname, "..", "claude", "settings.user.json");
const PREVIOUS_STOP_ENTRY: Hook = {
  type: "command",
  command: 'node "__KHEREP_CLAUDE_HOME__/kherep/hook-runtime/entry.mts" reader "__KHEREP_CLAUDE_HOME__/hooks/obs-result-check.mts"',
};

function previousTemplate(): unknown {
  const settings = JSON.parse(fs.readFileSync(SOURCE, "utf8")) as { hooks: Hooks };
  settings.hooks.PreToolUse = settings.hooks.PreToolUse!.filter((group) => group.matcher !== "SubagentHandback");
  settings.hooks.PostToolUse = settings.hooks.PostToolUse!.filter((group) => group.matcher !== "SubagentHandback" && group.matcher !== "Agent|Task");
  const stop = settings.hooks.SubagentStop!.find((group) => group.matcher === "claude-obs")!;
  stop.hooks = [PREVIOUS_STOP_ENTRY];
  return settings;
}

function wired(hooks: Hooks, main: string): { event: string; matcher: string }[] {
  return Object.entries(hooks).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks
    .filter((hook) => typeof hook.command === "string" && hook.command.includes(`/hooks/${main}"`))
    .map(() => ({ event, matcher: group.matcher ?? "" }))));
}

function quietly(render: () => void): string[] {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...items: unknown[]) => { lines.push(items.join(" ")); };
  try {
    render();
  } finally {
    console.log = log;
  }
  return lines;
}

test("an upgrade from the previous template keeps exactly one entry of each observation hook", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obs-hooks-upgrade-render-"));
  try {
    const previous = path.join(dir, "previous.user.json");
    const project = path.join(dir, "project.src.json");
    fs.writeFileSync(previous, JSON.stringify(previousTemplate()));
    fs.writeFileSync(project, "{}");
    for (const profile of ["win", "mac"]) {
      const out = (name: string) => path.join(dir, `${profile}.${name}.json`);
      const args = (source: string, existingUser: string, existingProject: string, user: string, proj: string) =>
        [profile, "/example/Kherep", "/example/credentials", "/example/.claude", source, project, existingUser, existingProject, user, proj];
      renderSettings(args(previous, "-", "-", out("user.before"), out("project.before")));
      const lines = quietly(() => renderSettings(args(SOURCE, out("user.before"), out("project.before"), out("user.after"), out("project.after"))));
      const before = (JSON.parse(fs.readFileSync(out("user.before"), "utf8")) as { hooks: Hooks }).hooks;
      const after = (JSON.parse(fs.readFileSync(out("user.after"), "utf8")) as { hooks: Hooks }).hooks;
      assert.deepEqual(wired(before, "obs-agent-bind.mts"), [], `${profile}: the previous template has no bind reader`);
      assert.deepEqual(wired(before, "obs-handback-record.mts"), [], `${profile}: the previous template has no recorder`);
      assert.deepEqual(wired(before, "obs-handback-gate.mts"), [], `${profile}: the previous template has no gate`);
      assert.deepEqual(wired(after, "obs-result-check.mts"), [{ event: "SubagentStop", matcher: "claude-obs" }], profile);
      assert.deepEqual(wired(after, "obs-agent-bind.mts"), [{ event: "PostToolUse", matcher: "Agent|Task" }], profile);
      const bind = after.PostToolUse!.find((group) => group.matcher === "Agent|Task")!.hooks;
      assert.equal(bind.length, 1, profile);
      assert.match(bind[0]!.command ?? "", /hook-runtime\/entry\.mts" reader "[^"\n]+\/hooks\/obs-agent-bind\.mts"$/);
      assert.equal(bind[0]!.timeout, 10, profile);
      assert.deepEqual(wired(after, "obs-handback-record.mts"), [{ event: "PostToolUse", matcher: "SubagentHandback" }], profile);
      assert.deepEqual(wired(after, "obs-handback-gate.mts"), [{ event: "PreToolUse", matcher: "SubagentHandback" }], profile);
      assert.deepEqual(lines.filter((line) => line.startsWith("hooks: replace ")), [], `${profile}: the gate is a new entry only`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the rendered Agent and Task entry runs through the staged runtime and creates binding receipts", (t) => {
  const root = path.resolve(import.meta.dirname, "..");
  const manifest = new Set(fs.readFileSync(path.join(root, "bootstrap/manifest/files.txt"), "utf8").split(/\r?\n/));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "obs-agent-bind-install-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hook = "hooks/obs-agent-bind.mts";
  const project = path.join(home, "project.src.json");
  const user = path.join(home, "user.rendered.json");
  fs.writeFileSync(project, "{}");
  quietly(() => renderSettings([process.platform === "win32" ? "win" : "mac", "/example/Kherep", "/example/credentials",
    home, SOURCE, project, "-", "-", user, path.join(home, "project.rendered.json")]));
  const settings = JSON.parse(fs.readFileSync(user, "utf8")) as { hooks: Hooks };
  assert.deepEqual(wired(settings.hooks, "obs-agent-bind.mts"), [{ event: "PostToolUse", matcher: "Agent|Task" }]);
  const command = settings.hooks.PostToolUse!.find((group) => group.matcher === "Agent|Task")!.hooks[0]!.command;
  const parsed = /^node "([^"\n]+)" (reader) "([^"\n]+)"$/.exec(command ?? "");
  assert.ok(parsed, "the rendered invocation has the runtime entry, reader mode and hook as separate arguments");
  const [, entry, mode, target] = parsed;
  assert.ok(entry && mode && target);
  assert.equal(path.normalize(entry), path.join(home, "kherep/hook-runtime/entry.mts"));
  assert.equal(path.normalize(target), path.join(home, hook));
  const staged = new Set<string>();
  function stage(relative: string): void {
    if (staged.has(relative)) return;
    staged.add(relative);
    assert.ok(manifest.has(relative), `${relative} is installed`);
    const source = path.join(root, "claude", relative);
    const target = path.join(home, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    declareCopy(source, target);
    const contents = fs.readFileSync(source, "utf8");
    for (const [, imported] of contents.matchAll(/(?:from\s+|import\()["'](\.\/[^"']+\.mts)["']/g)) {
      stage(path.posix.join(path.posix.dirname(relative), imported!));
    }
  }
  stage(hook);
  for (const relative of manifest) if (relative.startsWith("kherep/hook-runtime/")) stage(relative);
  const event = {
    hook_event_name: "PostToolUse", tool_name: "Agent", session_id: "session-fixture",
    tool_use_id: "toolu_agent_fixture", tool_input: { subagent_type: "claude-obs", prompt: "- measured: `node test.mts` -> 1 pass" },
    tool_response: { status: "completed", agentId: "child-fixture" },
  };
  const invoke = (input: string) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", entry, mode, target], {
    input, encoding: "utf8", windowsHide: true,
    env: { SYSTEMROOT: process.env.SYSTEMROOT, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
  });
  for (const tool_name of ["Agent", "Task"]) {
    const run = invoke(JSON.stringify({ ...event, tool_name, session_id: `session-fixture-${tool_name.toLowerCase()}` }));
    assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
  }
  const bad = invoke("{");
  assert.deepEqual([bad.status, bad.stderr], [0, ""]);
  const rejected = { systemMessage: "Kherep obs-promotion: the Agent dispatch could not be bound to its child; check the handback by hand." };
  assert.deepEqual(JSON.parse(bad.stdout), rejected);
  const unbound = invoke(JSON.stringify({ ...event, tool_response: { status: "completed" } }));
  assert.deepEqual([unbound.status, JSON.parse(unbound.stdout), unbound.stderr], [0, rejected, ""]);
  const state = path.join(home, ".cache", "obs-result-check");
  const bound = fs.readdirSync(state).sort();
  assert.equal(bound.length, 2);
  for (const [index, tool] of ["agent", "task"].entries()) {
    const file = bound[index]!;
    assert.match(file, new RegExp(`^session-fixture-${tool}\\.run\\.[a-f0-9]{64}\\.bind$`));
    assert.equal(fs.readFileSync(path.join(state, file), "utf8"), "toolu_agent_fixture\nmeasured=1 findings=1\n");
  }
});
