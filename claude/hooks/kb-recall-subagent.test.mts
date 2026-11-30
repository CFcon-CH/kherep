#!/usr/bin/env node
// Issue #1039. kb-recall-subagent.mts (SubagentStart) as Claude Code runs it:
// it delivers the block kb-recall-dispatch.mts recorded as additionalContext of
// the started subagent, gives parallel dispatches of one type one block each
// (concurrent starts never share a record), honours the kill switch, delivers
// nothing for a private brief, an expired record or another agent type, and
// fails open.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { dispatchRecall } from "./kb-recall-dispatch.mts";
import { subagentRecall } from "./kb-recall-subagent.mts";
import { HIT_STDOUT, hitLine, sandbox, SESSION, TRACE } from "./kb-recall.fixture.mts";
import type { RecallResult } from "./lib/kb-recall-format.mts";

const box = sandbox();
test.after(() => box.remove());
const MARKER = ["work", "credentials"].join("-");
const hits = (id: string, title: string) => ({ stdout: HIT_STDOUT([hitLine(id, title)]), stderr: TRACE, exit: 0 });
let seq = 0;
const brief = (topic: string) => `Investigate the ${topic} between the guards and the recall hook, run ${++seq}.`;

interface Out { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
function dispatch(agent: string, prompt: string, spec = hits("101", "Hook order"), extra: Record<string, string> = {}): string {
  const run = box.run("kb-recall-dispatch.mts", { session_id: SESSION, cwd: box.cwd, hook_event_name: "PreToolUse", tool_name: "Agent",
    tool_use_id: `toolu_${++seq}`, tool_input: { subagent_type: agent, model: "sonnet", description: "Look", prompt } },
  { KB_RECALL_FAKE_SCRIPT: box.script(spec), ...extra });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout ? (JSON.parse(run.stdout) as Out).hookSpecificOutput.additionalContext : "";
}
const startPayload = (agent: string) =>
  ({ session_id: SESSION, cwd: box.cwd, hook_event_name: "SubagentStart", agent_id: `agent-${++seq}`, agent_type: agent });
function start(agent: string, extra: Record<string, string> = {}): Out | null {
  const run = box.run("kb-recall-subagent.mts", startPayload(agent), extra);
  assert.equal(run.status, 0, run.stderr);
  return run.stdout ? JSON.parse(run.stdout) as Out : null;
}
function startAsync(agent: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(box.home, "hooks", "kb-recall-subagent.mts")], { env: box.env() });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}`))));
    child.stdin.end(JSON.stringify(startPayload(agent)));
  });
}

test("the recorded block reaches the started subagent as SubagentStart additionalContext, once", () => {
  const block = dispatch("Explore", brief("delivery"));
  assert.match(block, /^KB RECALL \(backend=model:claude-code, hits=1\):\n101 \| evidence-verified \| Hook order/);
  assert.deepEqual(start("Explore"), { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: block } });
  assert.equal(start("Explore"), null);
});

test("parallel dispatches of one type: concurrent starts get one block each, never the same", async () => {
  const blocks = [dispatch("parallel-agent", brief("first"), hits("201", "First page")),
    dispatch("parallel-agent", brief("second"), hits("202", "Second page")),
    dispatch("parallel-agent", brief("third"), hits("203", "Third page"))];
  assert.equal(new Set(blocks).size, 3);
  const outs = await Promise.all([startAsync("parallel-agent"), startAsync("parallel-agent"), startAsync("parallel-agent")]);
  const got = outs.map((stdout) => (JSON.parse(stdout) as Out).hookSpecificOutput.additionalContext);
  assert.deepEqual([...got].sort(), [...blocks].sort());
  assert.equal(start("parallel-agent"), null);
});

test("sequential starts take the records in the order the dispatch hooks started, not the order they finished", async () => {
  const result = (id: string): RecallResult => ({ outcome: "hits", backend: "twg", hits: [{ id, title: `Page ${id}`, evidence: "evidence-verified" }], dropped: 0, trace: null });
  const run = (id: string, startedAt: number) => dispatchRecall({ session_id: SESSION, cwd: box.cwd, tool_name: "Agent", tool_use_id: `toolu_order_${id}`,
    tool_input: { subagent_type: "order-agent", prompt: brief(`order ${id}`) } }, { env: box.env(), configPath: box.config, home: box.home,
    start: startedAt, release: () => {}, search: async () => result(id) });
  const late = await run("302", Date.now() - 1_000);
  const early = await run("301", Date.now() - 2_000);
  assert.equal(subagentRecall(startPayload("order-agent"), box.home, box.env())!.hookSpecificOutput.additionalContext, early!.hookSpecificOutput.additionalContext);
  assert.equal(subagentRecall(startPayload("order-agent"), box.home, box.env())!.hookSpecificOutput.additionalContext, late!.hookSpecificOutput.additionalContext);
});

test("accepted limit: a recorded dispatch that never starts (guard deny) shifts the next start of its type by one record", () => {
  const orphan = dispatch("orphan-agent", brief("denied"), hits("401", "Denied page"));
  const started = dispatch("orphan-agent", brief("started"), hits("402", "Started page"));
  assert.equal(start("orphan-agent")!.hookSpecificOutput.additionalContext, orphan);
  assert.equal(start("orphan-agent")!.hookSpecificOutput.additionalContext, started);
});

test("kill switch: KHEREP_RECALL=off delivers nothing and claims nothing", () => {
  const block = dispatch("killswitch-agent", brief("kill switch"));
  assert.equal(start("killswitch-agent", { KHEREP_RECALL: "off" }), null);
  assert.equal(start("killswitch-agent")!.hookSpecificOutput.additionalContext, block);
});

test("privacy: a private brief records nothing, so its subagent gets nothing", () => {
  assert.equal(dispatch("private-agent", `Read ${MARKER} of the host and summarise them in detail please.`), "KB RECALL skipped: privacy");
  assert.equal(start("private-agent"), null);
});

test("another agent type, an expired record, a payload without session or type: nothing", () => {
  dispatch("expiry-agent", brief("expiry"));
  assert.equal(start("other-agent"), null);
  assert.equal(subagentRecall(startPayload("expiry-agent"), box.home, box.env(), Date.now() + 61_000), null);
  assert.equal(subagentRecall({ agent_type: "expiry-agent" }, box.home, box.env()), null);
  assert.equal(subagentRecall({ session_id: SESSION }, box.home, box.env()), null);
  assert.equal(subagentRecall(null, box.home, box.env()), null);
  assert.ok(start("expiry-agent"));
});

test("fail open: a malformed payload prints nothing and exits 0", () => {
  const run = box.run("kb-recall-subagent.mts", "{not json");
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});

test("through the hook runtime entry in reader mode", () => {
  const block = dispatch("entry-agent", brief("entry"));
  const run = box.runEntry("kb-recall-subagent.mts", startPayload("entry-agent"));
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: block } });
});
