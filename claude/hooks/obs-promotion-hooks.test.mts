#!/usr/bin/env node
// Synthetic Claude Agent, SubagentHandback and Stop events for the promotion join.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { decide as bindAgent } from "./obs-agent-bind.mts";
import { decide as gate } from "./obs-handback-gate.mts";
import { decide as record } from "./obs-handback-record.mts";
import { decide as stop } from "./obs-result-check.mts";
import { promotion, withPromotion } from "./observation-stop.mts";
import { FAILED_MESSAGE, pageLinesReason, stateDir } from "./lib/obs-handback-state.mts";
import { promotionReason } from "./lib/obs-promotion-policy.mts";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "obs-promotion-hooks-test-")));
const CHECKOUT_HOME = path.resolve(import.meta.dirname, "..");
const CHECKOUT_STATE = stateDir(CHECKOUT_HOME);
const planted: string[] = [];
function cleanCheckout(): void {
  for (const file of planted) fs.rmSync(file, { force: true });
  for (const dir of [CHECKOUT_STATE, path.dirname(CHECKOUT_STATE)]) {
    try { fs.rmdirSync(dir); } catch { /* absent, or still used by another test file */ }
  }
}
test.after(() => { fs.rmSync(TMP, { recursive: true, force: true }); cleanCheckout(); });

let seq = 0;
function home(): string {
  const dir = path.join(TMP, `home-${++seq}`);
  fs.mkdirSync(dir);
  return dir;
}
const SID = "0f3c2a9e-1b7d-4c55-9e21-5a0d6b8c4f17";
const brief = (h: string, line: string, sid = SID) => {
  fs.mkdirSync(stateDir(h), { recursive: true });
  fs.writeFileSync(path.join(stateDir(h), `${sid}.brief`), line);
};
const MEASURED = "- measured: `node fixture.test.mts` -> 1 pass\n- relayed: synthetic fixture result";
const RELAYED = "- relayed: synthetic fixture result\n- measured: `node fixture.test.mts` -> 1 pass";
const bind = (h: string, child: string, prompt = MEASURED, status = "completed", extra: Record<string, unknown> = {}) =>
  bindAgent({
    hook_event_name: "PostToolUse", tool_name: "Agent", session_id: SID, tool_use_id: `agent_${child}`,
    tool_input: { subagent_type: "claude-obs", prompt }, tool_response: { status, agentId: child }, ...extra,
  }, h);
const HIT = "OBS-RESULT: wrote 2 11,12\n11 finding=1 evidence=assumed Build passes\n12 finding=2 evidence=confirmed Endpoint answers";
const UNLABELLED = "OBS-RESULT: wrote 1 13\n13 (id, title) old page line";
const handback = (message: string, extra: Record<string, unknown> = {}) => ({ session_id: SID, agent_id: "rec-1", agent_type: "claude-obs",
  tool_name: "SubagentHandback", tool_input: { message }, tool_use_id: "toolu_01", ...extra });
const finish = (h: string, warnings?: string[]) => promotion({ session_id: SID, stop_hook_active: true }, h, warnings);

test("a foreground result before binding and a background result after binding match only their own brief", () => {
  for (const foregroundFirst of [true, false]) {
    const h = home();
    brief(h, "measured=2 findings=2\n");
    const foreground = () => {
      assert.equal(record(handback(HIT, { agent_id: "cross-a" }), h), null);
      assert.equal(bind(h, "cross-a"), null);
    };
    const background = () => {
      assert.equal(bind(h, "cross-b", RELAYED, "async_launched"), null);
      const message = "OBS-RESULT: wrote 1 32\n32 finding=1 evidence=assumed Other finding";
      assert.equal(record(handback(message, { agent_id: "cross-b" }), h), null);
    };
    for (const call of foregroundFirst ? [foreground, background] : [background, foreground]) call();
    assert.equal(finish(h), promotionReason(["11"]));
    assert.equal(finish(h), null, "a parent continuation cannot deliver a pair again");
  }
});

test("a result missing its binding at one Stop stays pending; replays are silent", () => {
  const h = home();
  const sent = handback(HIT);
  assert.equal(record(sent, h), null);
  const warnings: string[] = [];
  assert.equal(finish(h, warnings), null);
  assert.match(warnings.join(" "), /could not be matched to its Agent dispatch/);
  assert.equal(finish(h, warnings), null);
  assert.equal(warnings.length, 1);
  assert.equal(bind(h, "rec-1"), null);
  assert.equal(finish(h), promotionReason(["11"]));
  assert.equal(bind(h, "rec-1"), null);
  assert.equal(record(sent, h), null);
  assert.equal(finish(h), null);
});

test("the binder requires the documented Agent event, status, parent key, child and session", () => {
  const h = home();
  for (const [status, extra] of [
    ["completed", { hook_event_name: "PreToolUse" }], ["completed", { tool_name: "Other" }],
    ["completed", { tool_input: { subagent_type: "other", prompt: MEASURED } }],
  ] as const) assert.equal(bind(h, "rec-1", MEASURED, status, extra), null);
  for (const extra of [
    { tool_use_id: undefined }, { session_id: undefined }, { tool_input: { subagent_type: "claude-obs" } },
    { tool_response: { status: "completed", agent_id: "rec-1" } }, { tool_response: { status: "unexpected" } },
    { tool_input: { subagent_type: "claude-obs", prompt: "No marked findings" } },
  ]) assert.match(bind(h, "rec-1", MEASURED, "completed", extra)?.systemMessage ?? "", /could not be bound to its child/);
  assert.equal(fs.existsSync(stateDir(h)), false);
});

test("conflicting binding or result slots prevent promotion for that child", () => {
  for (const slot of ["bind", "result"]) {
    const h = home();
    assert.equal(bind(h, "rec-1"), null);
    assert.equal(record(handback(HIT), h), null);
    if (slot === "bind") {
      assert.match(bind(h, "rec-1", RELAYED)?.systemMessage ?? "", /could not be bound/);
    } else {
      assert.match(record(handback(HIT.replace("evidence=assumed", "evidence=confirmed")), h)?.systemMessage ?? "", /could not be matched/);
    }
    const warnings: string[] = [];
    assert.equal(finish(h, warnings), null);
    assert.match(warnings.join(" "), /could not be matched/);
    assert.equal(finish(h, warnings), null);
    assert.equal(warnings.length, 1);
  }
});

test("malformed stored bindings and results warn once without scheduling a promotion", () => {
  for (const [slot, malformed] of [[".bind", "agent_rec-1\nmeasured=2 findings=1\n"], [".result", "toolu_01\n11:invalid:assumed"]]) {
    const h = home();
    assert.equal(bind(h, "rec-1"), null);
    assert.equal(record(handback(HIT), h), null);
    const dir = stateDir(h);
    const file = fs.readdirSync(dir).find((name) => name.endsWith(slot!));
    assert.ok(file);
    fs.writeFileSync(path.join(dir, file), malformed!);
    const warnings: string[] = [];
    assert.equal(finish(h, warnings), null);
    assert.equal(finish(h, warnings), null);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /child result could not be matched to its Agent dispatch/);
  }
});

test("the run files contain normalized positions and labels, and abandoned records expire", () => {
  const h = home();
  assert.equal(bind(h, "rec-1", `${MEASURED}\nExample prompt detail`), null);
  assert.equal(record(handback(HIT), h), null);
  const dir = stateDir(h);
  const runFiles = fs.readdirSync(dir).filter((name) => name.includes(".run."));
  assert.equal(runFiles.length, 2);
  const content = (suffix: string) => fs.readFileSync(path.join(dir, runFiles.find((name) => name.endsWith(suffix))!), "utf8");
  assert.equal(content(".bind"), "agent_rec-1\nmeasured=1 findings=2\n");
  assert.equal(content(".result"), "toolu_01\n11:1:assumed\n12:2:confirmed");
  const old = new Date(Date.now() - 25 * 3_600_000);
  for (const file of runFiles) fs.utimesSync(path.join(dir, file), old, old);
  assert.equal(bind(h, "different"), null, "the next launch prunes abandoned pairs");
  assert.equal(finish(h), null);
  for (const file of runFiles) assert.equal(fs.existsSync(path.join(dir, file)), false);
});

test("every measured finding filed confirmed stays silent at the parent Stop", () => {
  const h = home();
  assert.equal(bind(h, "rec-1"), null);
  assert.equal(record(handback(HIT.replace("evidence=assumed", "evidence=confirmed")), h), null);
  assert.equal(finish(h), null);
});

test("invalid child or session produces a warning only for potentially promotable pages", () => {
  const h = home();
  assert.match(record(handback(HIT, { session_id: undefined }), h)?.systemMessage ?? "", /could not be joined to the dispatch brief \(no session id\)/);
  assert.match(record(handback(HIT, { agent_id: undefined }), h)?.systemMessage ?? "", /could not be matched/);
  assert.equal(record(handback(HIT.replace("evidence=assumed", "evidence=confirmed"), { session_id: undefined }), h), null);
  assert.deepEqual(fs.readdirSync(stateDir(h)), ["rec-1.delivered"]);
});

test("the recorder stages neither a failed nor an empty report", () => {
  const h = home();
  assert.equal(bind(h, "rec-1"), null);
  assert.deepEqual(record(handback("OBS-RESULT: failed broker down created=11\n11 finding=1 evidence=assumed T"), h), { systemMessage: FAILED_MESSAGE });
  assert.equal(record(handback("OBS-RESULT: empty nothing new"), h), null);
  assert.equal(finish(h), null);
});

const stopFields = (extra: Record<string, unknown>) => ({ session_id: SID, hook_event_name: "SubagentStop", agent_id: "stop-1",
  agent_type: "claude-obs", stop_hook_active: false, ...extra });
function handbackTranscript(message: string, ok?: boolean, id = "toolu_h"): string {
  const file = path.join(TMP, `agent-${++seq}.jsonl`);
  const entries: unknown[] = [
    { type: "user", isSidechain: true, message: { role: "user", content: "brief" } },
    { type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "tool_use", id, name: "SubagentHandback", input: { message } }] } },
  ];
  if (ok !== undefined) entries.push({ type: "user", isSidechain: true, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: !ok }] } });
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return file;
}

// A refusal is once per child; only a delivered handback reaches the recorder.
test("corrected delivery promotes once and a resent old form warns after joining", () => {
  const h = home();
  for (const [agent_id, message, page] of [["corrected", HIT, "11"], ["old-form", UNLABELLED, "13"]]) {
    const sent = (text: string) => handback(text, { agent_id });
    assert.equal(gate(sent(UNLABELLED), h)?.hookSpecificOutput.permissionDecisionReason, pageLinesReason());
    assert.equal(gate(sent(message), h), null);
    assert.equal(record(sent(message), h), null);
    assert.equal(bind(h, agent_id), null);
    const warnings: string[] = [];
    assert.equal(finish(h, warnings), agent_id === "corrected" ? promotionReason([page!]) : null);
    if (agent_id === "old-form") assert.match(warnings.join(" "), /page\(s\) 13 could not be read/);
    assert.equal(finish(h), null);
  }
});

test("a page position past the exact bound brief warns and is never a hit", () => {
  const h = home();
  assert.equal(bind(h, "rec-1"), null);
  assert.equal(record(handback("OBS-RESULT: wrote 1 13\n13 finding=3 evidence=assumed Third finding"), h), null);
  const warnings: string[] = [];
  assert.equal(finish(h, warnings), null);
  assert.match(warnings.join(" "), /page\(s\) 13 could not be read/);
});

test("normal final messages and only confirmed transcript handbacks can stage a promotion", async () => {
  for (const source of ["final", "delivered", "unknown", "error"]) {
    const h = home();
    assert.equal(bind(h, "stop-1"), null);
    const fields = source === "final" ? { last_assistant_message: HIT } : {
      agent_transcript_path: handbackTranscript(HIT, source === "unknown" ? undefined : source === "delivered"),
    };
    const run = () => stop(stopFields(fields), { home: h, waitMs: 0 });
    const output = await run();
    if (source === "unknown" || source === "error") {
      assert.match((output as { systemMessage?: string })?.systemMessage ?? "", /delivery was not confirmed|handback did not execute/);
      assert.equal(finish(h), null);
      continue;
    }
    assert.equal(output, null);
    assert.equal(finish(h), promotionReason(["11"]));
    assert.equal(await run(), null, "a resumed run's same payload");
    assert.equal(finish(h), null);
  }
});

test("a recorded handback and its confirmed transcript fallback can never deliver twice", async () => {
  const h = home();
  assert.equal(bind(h, "stop-1"), null);
  assert.equal(record(handback(HIT, { agent_id: "stop-1", tool_use_id: "toolu_h" }), h), null);
  assert.equal(finish(h), promotionReason(["11"]));
  const fields = stopFields({ agent_transcript_path: handbackTranscript(HIT, true) });
  assert.equal(await stop(fields, { home: h, waitMs: 0 }), null, "sees the recorder's verdict");
  assert.equal(await stop(fields, { home: h, waitMs: 0 }), null, "fallback on the same result");
  assert.equal(finish(h), null);
});

test("the stop hook keeps a failed or empty final message as before and stages neither", async () => {
  const h = home();
  assert.equal(bind(h, "stop-1"), null);
  assert.deepEqual(await stop(stopFields({ last_assistant_message: "OBS-RESULT: failed broker down" }), { home: h, waitMs: 0 }), { systemMessage: FAILED_MESSAGE });
  assert.equal(await stop(stopFields({ last_assistant_message: "OBS-RESULT: empty nothing new" }), { home: h, waitMs: 0 }), null);
  assert.equal(finish(h), null);
});

test("legacy queued files and native results merge in numeric order with no duplicate page or continuation", () => {
  const h = home();
  assert.equal(bind(h, "rec-1"), null);
  assert.equal(record(handback(HIT, { tool_use_id: undefined }), h), null);
  fs.writeFileSync(path.join(stateDir(h), `${SID}.promote`), "11,2\n");
  fs.writeFileSync(path.join(stateDir(h), `${SID}.promote.1.abcd`), "10,2\n");
  assert.equal(finish(h), promotionReason(["2", "10", "11"]));
  assert.equal(record(handback(HIT, { tool_use_id: undefined }), h), null);
  assert.equal(finish(h), null);
  for (const value of [null, "text", [SID], { session_id: 7 }]) assert.equal(promotion(value, h), null);
});

test("withPromotion merges the promotion into one block", () => {
  const block = { decision: "block" as const, reason: "Session observation." };
  assert.equal(withPromotion(null, null), null);
  assert.equal(withPromotion(block, null), block);
  assert.deepEqual(withPromotion(null, "P"), { decision: "block", reason: "P" });
  assert.deepEqual(withPromotion(block, "P"), { decision: "block", reason: "Session observation.\n\nP" });
});

function spawnHook(name: string, payload: unknown, env: Record<string, string> = {}): string {
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(import.meta.dirname, name)],
    { input: JSON.stringify(payload), encoding: "utf8", env: { PATH: process.env.PATH, ...env, ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}) } });
  assert.equal(result.status, 0);
  return result.stdout;
}

test("observation-stop: a pending promotion blocks once, also on a continuation", () => {
  const sid = randomUUID();
  const file = path.join(CHECKOUT_STATE, `${sid}.promote`);
  planted.push(file);
  fs.mkdirSync(CHECKOUT_STATE, { recursive: true });
  fs.writeFileSync(file, "123,456\n");
  const payload = { session_id: sid, stop_hook_active: true, cwd: TMP, hook_event_name: "Stop" };
  assert.deepEqual(JSON.parse(spawnHook("observation-stop.mts", payload)), { decision: "block", reason: promotionReason(["123", "456"]) });
  assert.equal(fs.existsSync(file), false, "consumed before it was emitted");
  assert.equal(spawnHook("observation-stop.mts", payload), "", "the second Stop is silent");
});

test("observation-stop: the observation block and a pending promotion merge into one block", () => {
  const sid = randomUUID();
  const file = path.join(CHECKOUT_STATE, `${sid}.promote`);
  planted.push(file);
  fs.mkdirSync(CHECKOUT_STATE, { recursive: true });
  fs.writeFileSync(file, "789\n");
  const transcript = path.join(TMP, `turn-${++seq}.jsonl`);
  fs.writeFileSync(transcript, [
    { type: "user", message: { role: "user", content: [{ type: "text", text: "change the file" }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/tmp/x" } }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const workspace = path.join(TMP, "workspace");
  const stdout = spawnHook("observation-stop.mts", { session_id: sid, stop_hook_active: false, cwd: path.join(workspace, "app"), transcript_path: transcript },
    { KHEREP_WORKSPACE: workspace });
  const output = JSON.parse(stdout) as { decision: string; reason: string };
  assert.equal(output.decision, "block");
  assert.match(output.reason, /^Session observation \(ROUTING\.md, Session observations\): this turn was substantial/);
  assert.ok(output.reason.endsWith(`\n\n${promotionReason(["789"])}`), "one block: the observation reason, then the promotion");
  assert.equal(fs.existsSync(file), false);
});

test("dispatch-contract-guard leaves no session-wide brief after an allowed claude-obs dispatch", () => {
  const sid = randomUUID();
  const file = path.join(CHECKOUT_STATE, `${sid}.brief`);
  planted.push(file);
  const dispatch = (prompt: string) => ({ session_id: sid, tool_name: "Agent", tool_input: { subagent_type: "claude-obs", model: "haiku", description: "Record", prompt } });
  const denied = spawnHook("dispatch-contract-guard.mts", dispatch("no markers"));
  assert.match(denied, /OBS_BRIEF_FORMAT/);
  assert.equal(fs.existsSync(file), false, "a denied dispatch records nothing");
  spawnHook("dispatch-contract-guard.mts", dispatch(`Session id: ${sid}\n- relayed: the operator\n- measured: \`node x.test.mts\` -> 12 pass`));
  assert.equal(fs.existsSync(file), false, "only a confirmed Agent event can bind the brief");
});

test("an abandoned legacy session brief cannot assign the other child's measured position", () => {
  const h = home();
  brief(h, "measured=2 findings=2\n");
  const first = "OBS-RESULT: wrote 1 21\n21 finding=1 evidence=assumed First finding";
  const second = "OBS-RESULT: wrote 1 32\n32 finding=2 evidence=assumed Second finding";
  assert.equal(record(handback(first, { agent_id: "cross-a" }), h), null);
  assert.equal(record(handback(second, { agent_id: "cross-b" }), h), null);
  assert.equal(promotion({ session_id: SID }, h), null);
});

test("an overlong page ID is refused once and remains visibly unreadable after delivery", () => {
  const id = "1234567890123456789012345678901";
  for (const normalPage of [true, false]) {
    const h = home();
    const status = normalPage ? `wrote 2 21,${id}\n21 finding=1 evidence=confirmed A finding` : `wrote 1 ${id}`;
    const event = handback(`OBS-RESULT: ${status}`);
    assert.equal(gate(event, h)?.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(gate(event, h), null);
    const warning = record(event, h)?.systemMessage ?? "";
    assert.match(warning, /a listed page has an unreadable identifier/);
    assert.ok(!warning.includes(id));
    assert.equal(bind(h, "rec-1"), null);
    assert.equal(finish(h), null);
  }
});

test("resumed child handbacks keep the original binding and each distinct receipt promotes once", async () => {
  const h = home();
  assert.equal(bind(h, "stop-1"), null);
  const second = "OBS-RESULT: wrote 1 22\n22 finding=1 evidence=assumed Resumed finding";
  const firstEvent = handback(HIT, { agent_id: "stop-1", tool_use_id: "toolu_original" });
  const secondStop = stopFields({ agent_transcript_path: handbackTranscript(second, true, "toolu_resumed") });
  assert.equal(record(firstEvent, h), null);
  assert.equal(finish(h), promotionReason(["11"]));
  assert.equal(await stop(secondStop, { home: h, waitMs: 0 }), null);
  assert.equal(finish(h), promotionReason(["22"]));
  assert.equal(record(firstEvent, h), null);
  assert.equal(await stop(secondStop, { home: h, waitMs: 0 }), null);
  assert.equal(finish(h), null);
});

test("a missing run cache is quiet and an unreadable cache gives a fixed notice", () => {
  const h = home();
  const warnings: string[] = [];
  assert.equal(finish(h, warnings), null);
  assert.deepEqual(warnings, []);
  fs.mkdirSync(path.dirname(stateDir(h)), { recursive: true });
  fs.writeFileSync(stateDir(h), "not a cache directory");
  assert.equal(finish(h, warnings), null);
  assert.deepEqual(warnings, ["Kherep obs-promotion: the child result cache is unavailable; check the handback by hand."]);
});

test("failed receipt and warning marker claims warn without promoting and existing claims stay quiet", (t) => {
  for (const marker of [".consumed", ".warned"]) {
    const h = home();
    if (marker === ".consumed") assert.equal(bind(h, "rec-1"), null);
    assert.equal(record(handback(HIT), h), null);
    const dir = stateDir(h);
    const result = fs.readdirSync(dir).find((name) => name.endsWith(".result"));
    assert.ok(result);
    const target = path.join(dir, result.replace(/\.result$/, marker));
    const original = fs.openSync;
    const open = t.mock.method(fs, "openSync", (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (file === target && flags === "wx") throw Object.assign(new Error("synthetic cache denial"), { code: "EACCES" });
      return original(file, flags, mode);
    });
    const warnings: string[] = [];
    try {
      assert.equal(finish(h, warnings), null);
      assert.deepEqual(warnings, ["Kherep obs-promotion: the child result cache is unavailable; check the handback by hand."]);
      assert.equal(fs.existsSync(target), false);
    } finally {
      open.mock.restore();
    }
    warnings.length = 0;
    if (marker === ".warned") {
      assert.equal(finish(h, warnings), null);
      assert.match(warnings.shift() ?? "", /could not be matched to its Agent dispatch/);
      assert.equal(finish(h, warnings), null);
      assert.equal(bind(h, "rec-1"), null);
    }
    assert.equal(finish(h), promotionReason(["11"]));
    assert.equal(finish(h, warnings), null);
    assert.deepEqual(warnings, []);
  }
});

test("a successful legacy Task event can bind the same documented response shape", () => {
  const h = home();
  assert.equal(bind(h, "rec-1", MEASURED, "completed", { tool_name: "Task" }), null);
  assert.equal(record(handback(HIT), h), null);
  assert.equal(finish(h), promotionReason(["11"]));
});
