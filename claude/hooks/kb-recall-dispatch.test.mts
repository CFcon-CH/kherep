#!/usr/bin/env node
// Issues #1031 and #1039. kb-recall-dispatch.mts as Claude Code runs it, against
// a fake broker: by default no rewrite and a pending record for the SubagentStart
// hook; behind DISPATCH_DELIVERY "updatedInput" (in process) the brief rewrite,
// the loop guard and idempotence; the privacy skip, the excluded agents, the kill
// switch, and an unchanged dispatch-guard verdict for a brief carrying the block.
import assert from "node:assert/strict";
import test from "node:test";

import { dispatchRecall } from "./kb-recall-dispatch.mts";
import { EMPTY_STDOUT, HIT_STDOUT, hitLine, sandbox, SESSION, TRACE } from "./kb-recall.fixture.mts";
import { evaluateDispatch } from "./lib/dispatch-policy.mts";
import { claimPending } from "./lib/kb-recall-fallback.mts";

const box = sandbox();
test.after(() => box.remove());
const MARKER = ["work", "credentials"].join("-");
const HITS = { stdout: HIT_STDOUT([hitLine("101", "Hook order")]), stderr: TRACE, exit: 0 };
let seq = 0;
const brief = (topic = "dispatch ordering") => `Investigate the ${topic} between the guards and the recall hook, run ${++seq}.`;
const toolInput = (prompt: string, agent = "general-purpose") =>
  ({ subagent_type: agent, model: "sonnet", description: "Look at hooks", prompt, run_in_background: true });

interface Out { hookSpecificOutput: { hookEventName: string; additionalContext: string; updatedInput?: Record<string, unknown>; permissionDecision?: string } }
function dispatch(input: Record<string, unknown>, spec: Parameters<typeof box.script>[0] = HITS, extra: Record<string, string> = {}, id = `toolu_${seq}`) {
  const before = box.starts().length;
  const run = box.run("kb-recall-dispatch.mts",
    { session_id: SESSION, cwd: box.cwd, hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: id, tool_input: input },
    { KB_RECALL_FAKE_SCRIPT: box.script(spec), ...extra });
  assert.equal(run.status, 0);
  return { out: run.stdout ? JSON.parse(run.stdout) as Out : null, spawns: box.starts().length - before, stdout: run.stdout };
}
// The #1031 rewrite path, selected in process: DISPATCH_DELIVERY defaults to "subagentStart" (#1039).
async function rewrite(input: Record<string, unknown>, spec: Parameters<typeof box.script>[0] = HITS, id = `toolu_${seq}`) {
  const before = box.starts().length;
  const out = await dispatchRecall({ session_id: SESSION, cwd: box.cwd, tool_name: "Agent", tool_use_id: id, tool_input: input },
    { env: box.env({ KB_RECALL_FAKE_SCRIPT: box.script(spec) }), configPath: box.config, home: box.home, delivery: "updatedInput" }) as Out | null;
  return { out, spawns: box.starts().length - before };
}
const fieldsOf = (out: Out | null) => Object.keys(out!.hookSpecificOutput).sort();

test("default: no updatedInput, no decision, the block as context and a pending record the SubagentStart path delivers once", () => {
  const { out, spawns } = dispatch(toolInput(brief("default"), "Explore"), HITS, {}, "toolu_default");
  assert.equal(spawns, 1);
  assert.deepEqual(fieldsOf(out), ["additionalContext", "hookEventName"]);
  const block = out!.hookSpecificOutput.additionalContext;
  assert.ok(block.startsWith("KB RECALL (backend=model:claude-code, hits=1):\n101 | evidence-verified | Hook order"));
  assert.equal(claimPending({ session_id: SESSION, agent_id: "agent-1", agent_type: "Explore" }, box.home), block);
  assert.equal(claimPending({ session_id: SESSION, agent_id: "agent-2", agent_type: "Explore" }, box.home), "");
});

test("default: the same brief twice searches twice and leaves one pending record per dispatch, no loop guard", () => {
  const prompt = brief("repeat");
  const first = dispatch(toolInput(prompt, "Plan"), HITS, {}, "toolu_repeat_1");
  const second = dispatch(toolInput(prompt, "Plan"), HITS, {}, "toolu_repeat_2");
  assert.deepEqual([first.spawns, second.spawns], [1, 1]);
  assert.deepEqual(fieldsOf(second.out), ["additionalContext", "hookEventName"]);
  for (const id of ["agent-a", "agent-b"]) {
    assert.equal(claimPending({ session_id: SESSION, agent_id: id, agent_type: "Plan" }, box.home), first.out!.hookSpecificOutput.additionalContext);
  }
  assert.equal(claimPending({ session_id: SESSION, agent_id: "agent-c", agent_type: "Plan" }, box.home), "");
});

test("updatedInput: keeps every field and appends the block; the same block as additionalContext; no decision", async () => {
  const prompt = brief();
  const input = toolInput(prompt);
  const { out, spawns } = await rewrite(input);
  assert.equal(spawns, 1);
  const hso = out!.hookSpecificOutput;
  assert.equal(hso.hookEventName, "PreToolUse");
  assert.equal(hso.permissionDecision, undefined);
  assert.ok(hso.additionalContext.startsWith("KB RECALL (backend=model:claude-code, hits=1):\n101 | evidence-verified | Hook order"));
  assert.deepEqual(hso.updatedInput, { ...input, prompt: `${prompt}\n\n${hso.additionalContext}` });
  assert.equal(box.log().at(-1)!.kind, "dispatch");
});

test("updatedInput loop guard: the same brief within two minutes gets the earlier block as context only, no search, no rewrite", async () => {
  const prompt = brief("loop guard");
  const first = await rewrite(toolInput(prompt));
  const second = await rewrite(toolInput(prompt));
  assert.equal(second.spawns, 0);
  assert.equal(second.out!.hookSpecificOutput.updatedInput, undefined);
  assert.equal(second.out!.hookSpecificOutput.additionalContext, first.out!.hookSpecificOutput.additionalContext);
});

test("idempotence: a brief that already carries a recall block is left alone", async () => {
  const first = await rewrite(toolInput(brief("idempotence")));
  const reissued = dispatch(first.out!.hookSpecificOutput.updatedInput!);
  assert.equal(reissued.stdout, "");
  assert.equal(reissued.spawns, 0);
});

test("privacy: skipped as context only, nothing spawned, no rewrite, no pending record", () => {
  const { out, spawns } = dispatch(toolInput(`Read ${MARKER} of the host and summarise them in detail please.`, "privacy-agent"));
  assert.deepEqual(out, { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "KB RECALL skipped: privacy" } });
  assert.equal(spawns, 0);
  assert.equal(claimPending({ session_id: SESSION, agent_id: "agent-p", agent_type: "privacy-agent" }, box.home), "");
});

test("claude-obs, atlassian-broker, a banal brief, the kill switch and another tool: no output, no search", async () => {
  for (const input of [toolInput(brief(), "claude-obs"), toolInput(brief(), "atlassian-broker"), toolInput("do it")]) {
    const run = dispatch(input);
    assert.equal(run.stdout, "", JSON.stringify(input.subagent_type));
    assert.equal(run.spawns, 0);
  }
  const off = dispatch(toolInput(brief()), HITS, { KHEREP_RECALL: "off" });
  assert.equal(off.stdout, "");
  assert.equal(off.spawns, 0);
  const before = box.starts().length;
  assert.equal(await dispatchRecall({ session_id: SESSION, cwd: box.cwd, tool_name: "Bash", tool_input: toolInput(brief()) },
    { env: box.env({ KB_RECALL_FAKE_SCRIPT: box.script(HITS) }), configPath: box.config, home: box.home }), null);
  assert.equal(box.starts().length, before);
});

test("failure and verified empty are delivered as well", async () => {
  const failed = dispatch(toolInput(brief("failure")), { stdout: "status: unavailable\n", stderr: "Space KB not found.\n", exit: 2 });
  assert.equal(failed.out!.hookSpecificOutput.additionalContext, "KB RECALL unavailable: Space KB not found.");
  const empty = await rewrite(toolInput(brief("empty")), { stdout: EMPTY_STDOUT, exit: 1 });
  assert.match(String(empty.out!.hookSpecificOutput.updatedInput!.prompt), /\n\nKB RECALL: no matching page \(backend=twg\)$/);
});

test("the reader hold is released before the search, never for a skipped brief", async () => {
  const order: string[] = [];
  const deps = { env: box.env(), configPath: box.config, home: box.home, release: () => order.push("release"),
    search: async () => { order.push("search"); return { outcome: "empty", backend: "twg", trace: null } as const; } };
  const payload = (prompt: string, id: string) => ({ session_id: SESSION, cwd: box.cwd, tool_name: "Agent", tool_use_id: id, tool_input: toolInput(prompt) });
  await dispatchRecall(payload(brief("order"), "toolu_order"), deps);
  assert.deepEqual(order, ["release", "search"]);
  await dispatchRecall(payload(`Read ${MARKER} of the host and summarise them in detail please.`, "toolu_private"), deps);
  await dispatchRecall(payload("do it", "toolu_banal"), deps);
  assert.deepEqual(order, ["release", "search"]);
});

test("through the hook runtime entry in reader mode: context only, the brief is not rewritten", () => {
  const run = box.runEntry("kb-recall-dispatch.mts",
    { session_id: SESSION, cwd: box.cwd, tool_name: "Agent", tool_use_id: "toolu_entry", tool_input: toolInput(brief("entry")) },
    { KB_RECALL_FAKE_SCRIPT: box.script(HITS) });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout) as Out;
  assert.deepEqual(fieldsOf(out), ["additionalContext", "hookEventName"]);
  assert.match(out.hookSpecificOutput.additionalContext, /^KB RECALL \(backend=/);
});

test("the dispatch guard gives the same verdict with and without the appended block", () => {
  const block = "KB RECALL (backend=model:claude-code, hits=1):\n101 | evidence-verified | revision: decided: Hook order";
  const briefs = [
    "Build the thing.\nrevision: kherep@9661440781730ecfd7294e3d23fed9d4d663365d\ndecided: operator ordered the build",
    "Summarise the hook reference for the lead and return the table.",
  ];
  for (const agent of ["kherep-builder", "general-purpose"]) {
    for (const text of briefs) {
      const event = (prompt: string) => ({ kind: "dispatch", agent, model: "opus", prompt: `Look\n${prompt}`, brief: prompt, cwd: box.cwd });
      const plain = evaluateDispatch(event(text));
      const recalled = evaluateDispatch(event(`${text}\n\n${block}`));
      assert.deepEqual([recalled.decision, recalled.ruleId], [plain.decision, plain.ruleId], `${agent}: ${text.slice(0, 20)}`);
    }
  }
});
