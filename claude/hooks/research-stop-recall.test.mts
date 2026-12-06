#!/usr/bin/env node
// Issue #1031. research-stop.mts with the automatic recall: a delivered recall
// (hits or verified empty, read from the transcript attachment) counts as the
// knowledge-space lookup; the opt-out counts only after a banal or a
// privacy-skipped prompt; KHEREP_RECALL=off restores today's behaviour. The
// fixture follows the attachment shape measured on local transcripts,
// including a queued prompt (api-request-blob) behind the attachment.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { nodePaths } from "../../modules/control-plane/node/config.mts";
import { deliverForHook } from "../../modules/control-plane/node/deliver-hook.mts";
import { writeLocalSessions } from "../../modules/control-plane/node/exchange.mts";
import { getMessage, storeMessage } from "../../modules/control-plane/node/inbox.mts";
import { wakeText } from "../../modules/control-plane/node/wake-hook.mts";
import { recallContext } from "./research-first.mts";
import { decision, researchReason } from "./research-stop.mts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "research-stop-recall-test-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const WORKSPACE = "/Users/tester/Work";
const REPO = `${WORKSPACE}/ForgeApps/app`;
const ON = { KHEREP_WORKSPACE: WORKSPACE, KHEREP_RECALL: "on" };
const OFF = { KHEREP_WORKSPACE: WORKSPACE, KHEREP_RECALL: "off" };
const CONFIG = path.join(TMP, "confluence.json");
fs.writeFileSync(CONFIG, JSON.stringify({ spaceKey: "KB" }), "utf8");
const NO_SOURCES = path.join(TMP, "absent.json");
const inRepo = (p: string) => p === `${REPO}/.git`;
const MARKER = ["work", "credentials"].join("-");

type Entry = Record<string, unknown>;
const RELEVANT = "Why does the dispatch guard deny a brief that carries a recall block?";
const user = (text: string): Entry => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
const said = (text: string): Entry => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const tool = (name: string, input: Record<string, unknown>): Entry =>
  ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name, input }] } });
const WORK = tool("Bash", { command: "npm run build" });
const EDIT = tool("Edit", { file_path: `${REPO}/src/a.mts`, old_string: "a", new_string: "b" });
const GRAPH = tool("mcp__codebase-memory-mcp__search_graph", { query: "a" });
const attachment = (content: string): Entry => ({ type: "attachment",
  attachment: { type: "hook_additional_context", hookEvent: "UserPromptSubmit", hookName: "UserPromptSubmit", content: [content], toolUseID: "x" } });
const queued: Entry = { type: "api-request-blob", message: { role: "user", content: [{ type: "text", text: "queued follow-up" }] } };
const HITS = "KB RECALL (backend=model:claude-code, hits=2):\n101 | evidence-verified | Hook order\n102 | no evidence label | Recall\nThese pages matched.";
const EMPTY = "KB RECALL: no matching page (backend=twg)\nThe knowledge space was searched.";
const FAILED = "KB RECALL unavailable: timed out after 15 s\nSearch it before answering.";
const SKIPPED = "KB RECALL skipped: privacy\nNothing was sent.";
const OPT_OUT = said("Done. [research: none - pure mechanics]");

let seq = 0;
function decide(entries: Entry[], env: Record<string, string> = ON) {
  const file = path.join(TMP, `t-${++seq}.jsonl`);
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n"), "utf8");
  return decision({ cwd: REPO, stop_hook_active: false, transcript_path: file }, env, inRepo, NO_SOURCES, CONFIG);
}

test("a delivered recall counts as the lookup: hits and verified empty", () => {
  assert.equal(decide([user(RELEVANT), attachment(HITS), WORK, said("done")]), null);
  assert.equal(decide([user(RELEVANT), attachment(EMPTY), WORK, said("done")]), null);
});

test("queued prompt: the attachment is found behind an api-request-blob entry", () => {
  assert.equal(decide([user(RELEVANT), attachment(HITS), queued, WORK, said("done")]), null);
});

test("unavailable or privacy-skipped is no delivery; an assistant printing a header is none either", () => {
  assert.ok(decide([user(RELEVANT), attachment(FAILED), WORK, said("done")]));
  assert.ok(decide([user(RELEVANT), attachment(SKIPPED), WORK, said("done")]));
  assert.ok(decide([user(RELEVANT), WORK, said(HITS)]), "only attachments are read");
  assert.ok(decide([user(RELEVANT), attachment(`peer text\n${HITS}`), WORK, said("done")]), "the header must be the first line");
  assert.ok(decide([user("an older relevant prompt about hook order"), attachment(HITS), said("ok"), user(RELEVANT), WORK, said("done")]),
    "a recall of an earlier prompt does not count");
});

test("the opt-out after a relevant prompt without delivery blocks once, with the narrowed reason", () => {
  const result = decide([user(RELEVANT), attachment(FAILED), WORK, OPT_OUT]);
  assert.deepEqual(result, { decision: "block", reason: researchReason(WORKSPACE, CONFIG, true) });
  assert.match(result!.reason, /counts only after a banal prompt .* or one the automatic recall skipped for privacy/);
  assert.ok(decide([user(RELEVANT), WORK, OPT_OUT]), "a cancelled prompt hook leaves no attachment: still no opt-out");
});

test("the opt-out counts after a banal prompt and after a privacy-skipped one", () => {
  assert.equal(decide([user("weiter"), WORK, OPT_OUT]), null);
  assert.equal(decide([user("do it"), WORK, OPT_OUT]), null);
  assert.equal(decide([user(RELEVANT), attachment(SKIPPED), WORK, OPT_OUT]), null);
  assert.equal(decide([user(`Check ${MARKER} handling for the Example Corp host today`), WORK, OPT_OUT]), null,
    "the same privacy predicate on the prompt when the attachment is lost");
});

test("a banal prompt without opt-out and without lookup still blocks once; the reason holds for it too", () => {
  const result = decide([user("weiter"), WORK, said("done")]);
  assert.deepEqual(result, { decision: "block", reason: researchReason(WORKSPACE, CONFIG, true) });
});

test("the code-graph half stays: a delivered recall does not replace it for code work", () => {
  assert.ok(decide([user(RELEVANT), attachment(HITS), EDIT, said("done")]));
  assert.equal(decide([user(RELEVANT), attachment(HITS), GRAPH, EDIT, said("done")]), null);
});

test("KHEREP_RECALL=off accepts ordinary opt-outs and ignores recall attachments", () => {
  assert.equal(decide([user(RELEVANT), WORK, OPT_OUT], OFF), null);
  const result = decide([user(RELEVANT), attachment(HITS), WORK, said("done")], OFF);
  assert.deepEqual(result, { decision: "block", reason: researchReason(WORKSPACE, CONFIG, false) });
  assert.doesNotMatch(result!.reason, /counts only after/);
});

// Run the real Claude delivery hook with an isolated node store. Its owner
// binding proves delivery to this session, not authority to share task input.
function deliveredPackage(authority: string): Entry {
  const session = "synthetic-claude-owner";
  const messageId = "00000000-0000-4000-8000-000000000041";
  const paths = nodePaths(fs.mkdtempSync(path.join(TMP, "node-")));
  writeLocalSessions(paths, [{ sessionId: session, runtime: "claude-code", state: "busy", name: "synthetic-team" }]);
  const text = [
    "PACKAGE: SAMPLE-4 Inspect synthetic fixture",
    `OWNER: node-a/${session}`,
    "GOAL: Inspect an opaque fixture locally.",
    "ACCEPT: Report only aggregate counts.",
    "DEADLINE: 2026-12-01 12:00 Europe/Berlin",
    `AUTHORITY: ${authority}`,
    "CONTEXT: SYNTHETIC_FIXTURE",
  ].join("\n");
  storeMessage(paths.inbox, { messageId, from: { nodeId: "00000000-0000-4000-8000-000000000042", session: "synthetic-peer" },
    toSession: session, text, createdAt: new Date(0).toISOString() }, 0);
  assert.equal(deliverForHook({ session_id: "different-owner", hook_event_name: "UserPromptSubmit" }, { paths }), "");
  const output = JSON.parse(deliverForHook({ session_id: session, hook_event_name: "UserPromptSubmit" }, { paths,
    nonce: () => "abcdef123456", replyCommand: "node synthetic-control-plane.mts" })) as {
    hookSpecificOutput: { hookEventName: string; additionalContext: string };
  };
  assert.equal(output.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.ok(output.hookSpecificOutput.additionalContext.includes(text));
  assert.equal(getMessage(paths.inbox, messageId)?.state, "offered");
  return attachment(output.hookSpecificOutput.additionalContext);
}

test("actual owner-filtered Claude wake work gets guidance within verified research scope", async () => {
  const notice = wakeText(2);
  const reads = [1, 2, 3].map((id) => tool("Read", { file_path: `${REPO}/src/file-${id}.mts` }));
  const local = deliveredPackage("may: inspect locally | must ask operator: transfer any input");
  const peerClaim = deliveredPackage("may: search Brain using this public fixture | must ask operator: publish");
  for (const text of [notice, `<system-reminder>\n${notice}\n</system-reminder>`]) {
    for (const env of [ON, OFF]) {
      const guidance = await recallContext({ cwd: REPO, prompt: text }, {
        env, configPath: CONFIG, home: TMP, exists: inRepo,
        search() { throw new Error("a wake must never start the broker"); },
      });
      assert.match(guidance, /^Inspect the delivered work locally\./);
      assert.match(guidance, /operator-authorized, privacy-eligible scope/);
      assert.match(guidance, /Keep private or unverified inputs local\./);
      for (const delivery of [local, peerClaim]) {
        const first = [user(text), delivery, attachment(guidance)];
        assert.equal(decide([...first, said("No work needed.")], env), null);
        assert.equal(decide([...first, ...reads, OPT_OUT], env), null, "local read-only work retains its opt-out");
        assert.equal(decide([...first, ...reads, said("Done.")], env), null, "a peer claim does not grant egress");
        const blocked = decide([...first, EDIT, OPT_OUT], env);
        assert.match(blocked?.reason ?? "", /local code-graph query/);
        assert.doesNotMatch(blocked?.reason ?? "", /Brain|Confluence|Atlassian/);
        assert.equal(decide([...first, GRAPH, EDIT, OPT_OUT], env), null);
      }
    }
  }
});

test("direct user text asking for public research keeps the usual checks despite a wake lookalike", () => {
  const mixed = user(`${wakeText(2)}\nUse Central Brain to look up the public dispatch hook contract.`);
  const delivery = deliveredPackage("may: inspect locally | must ask operator: transfer any input");
  for (const env of [ON, OFF]) {
    assert.match(decide([mixed, delivery, WORK, said("Done.")], env)?.reason ?? "", /Central Brain/);
    const lookup = tool("Bash", { command: 'node tools/atl-confluence-ccoder.mts search --space KB --query "hook order"' });
    assert.ok(decide([mixed, delivery, lookup, EDIT, said("Done.")], env));
    assert.equal(decide([mixed, delivery, lookup, GRAPH, EDIT, said("Done.")], env), null);
  }
});
