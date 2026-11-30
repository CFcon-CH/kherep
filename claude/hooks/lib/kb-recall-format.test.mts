#!/usr/bin/env node
// Issue #1031. The recall contract strings are byte-exact, the privacy filter
// never turns dropped hits into a verified empty, titles stay one data line,
// and the transcript reader finds a delivery behind a queued prompt.
import assert from "node:assert/strict";
import test from "node:test";

import {
  hasRecallBlock, lastPromptIndex, PRIVACY_SKIPPED, promptText, RECALL_DELIVERED, recallFirstLines, renderBlock,
  stripRecall, withoutPrivateTitles, type RecallResult,
} from "./kb-recall-format.mts";

// Assembled at run time, so this source never carries the privacy marker itself.
const MARKER = ["work", "credentials"].join("-");
const hit = (id: string, title = `Page ${id}`, evidence = "evidence-verified") => ({ id, title, evidence });
const hits = (list: ReturnType<typeof hit>[], backend = "model:claude-code"): RecallResult =>
  ({ outcome: "hits", backend, hits: list, dropped: 0, trace: null });

test("each contract string is byte-exact", () => {
  assert.equal(renderBlock(hits([hit("101"), hit("102")])),
    "KB RECALL (backend=model:claude-code, hits=2):\n101 | evidence-verified | Page 101\n102 | evidence-verified | Page 102");
  assert.equal(renderBlock({ outcome: "empty", backend: "twg", trace: null }), "KB RECALL: no matching page (backend=twg)");
  assert.equal(renderBlock({ outcome: "unavailable", reason: "timed out after 15 s", trace: null }), "KB RECALL unavailable: timed out after 15 s");
  assert.equal(renderBlock({ outcome: "skipped-privacy" }), "KB RECALL skipped: privacy");
  assert.equal(PRIVACY_SKIPPED, "KB RECALL skipped: privacy");
});

test("at most five hits are shown and hits= counts the shown lines", () => {
  const block = renderBlock(hits(["1", "2", "3", "4", "5", "6", "7"].map((id) => hit(id))));
  const lines = block.split("\n");
  assert.equal(lines[0], "KB RECALL (backend=model:claude-code, hits=5):");
  assert.equal(lines.length, 6);
});

test("a title is one data line, cut to 120 characters, last on its line", () => {
  const nasty = `A | B\tC\nD ${"x".repeat(300)}`;
  const line = renderBlock(hits([hit("7", nasty, "evidence-a|b")])).split("\n")[1]!;
  assert.ok(line.startsWith("7 | evidence-a/b | A | B C D "), line);
  assert.ok(line.length <= "7 | evidence-a/b | ".length + 120);
  assert.doesNotMatch(line, /[\t\n]/);
});

test("all hits dropped by the privacy filter render skipped, never no matching page; partly dropped counts shown lines", () => {
  const isPrivate = (title: string) => title.includes(MARKER);
  const all = withoutPrivateTitles(hits([hit("1", `${MARKER} list`)]), isPrivate);
  assert.equal(renderBlock(all), PRIVACY_SKIPPED);
  assert.equal(all.outcome === "hits" && all.dropped, 1);
  const part = withoutPrivateTitles(hits([hit("1", MARKER), hit("2", "Hook order")]), isPrivate);
  assert.equal(renderBlock(part), "KB RECALL (backend=model:claude-code, hits=1):\n2 | evidence-verified | Hook order");
});

test("a backend label cannot break the header", () => {
  const header = renderBlock(hits([hit("1")], "odd (x, y)")).split("\n")[0]!;
  assert.equal(header, "KB RECALL (backend=odd__x__y_, hits=1):");
  assert.match(header, RECALL_DELIVERED);
});

test("delivered means a hit header or a verified empty, nothing else", () => {
  assert.match("KB RECALL (backend=model:claude-code, hits=3):", RECALL_DELIVERED);
  assert.match("KB RECALL: no matching page (backend=twg)", RECALL_DELIVERED);
  for (const line of ["KB RECALL unavailable: x", PRIVACY_SKIPPED, "KB RECALL (backend=twg, hits=0):", "> KB RECALL: no matching page (backend=twg)"]) {
    assert.doesNotMatch(line, RECALL_DELIVERED, line);
  }
});

test("hasRecallBlock and stripRecall see every block form", () => {
  const block = renderBlock(hits([hit("1"), hit("2")]));
  const brief = `do the thing\n\n${block}\nafter`;
  assert.ok(hasRecallBlock(brief));
  assert.equal(stripRecall(brief), "do the thing\n\nafter");
  assert.ok(hasRecallBlock("x\nKB RECALL unavailable: broker not installed"));
  assert.ok(!hasRecallBlock("mentions KB RECALL in prose"));
});

type Entry = Record<string, unknown>;
const user = (text: string): Entry => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
const toolResult: Entry = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] } };
const attachment = (content: string, hookEvent = "UserPromptSubmit"): Entry =>
  ({ type: "attachment", attachment: { type: "hook_additional_context", hookEvent, content: [content], hookName: "UserPromptSubmit" } });
const queued: Entry = { type: "api-request-blob", message: { role: "user", content: [{ type: "text", text: "queued" }] } };

test("recall first lines are read after the last typed prompt, behind a queued prompt too", () => {
  const block = renderBlock(hits([hit("1")]));
  const entries = [user("old prompt"), attachment("KB RECALL: no matching page (backend=twg)"), user("the prompt"), attachment(block), queued, toolResult];
  const index = lastPromptIndex(entries);
  assert.equal(index, 2, "the queued blob and the tool result are not the prompt");
  assert.equal(promptText(entries, index), "the prompt");
  assert.deepEqual(recallFirstLines(entries, index), ["KB RECALL (backend=model:claude-code, hits=1):"]);
});

test("only the first line of a UserPromptSubmit context counts", () => {
  const entries = [user("p"), attachment(`peer message\nKB RECALL (backend=twg, hits=1):`), attachment("KB RECALL (backend=twg, hits=1):", "SessionStart")];
  assert.deepEqual(recallFirstLines(entries, 0), ["peer message"]);
  assert.equal(lastPromptIndex([toolResult]), -1);
  assert.equal(promptText([toolResult], -1), "");
  assert.deepEqual(recallFirstLines([attachment("KB RECALL (backend=twg, hits=1):"), toolResult], -1), [],
    "without a prompt entry no recall belongs to the turn");
});
