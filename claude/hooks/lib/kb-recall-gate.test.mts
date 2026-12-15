#!/usr/bin/env node
// Issue #1031. The banal gate, the query and the privacy predicate are
// deterministic: the lead's thresholds, acknowledgement list and harness
// payload kinds, the same privacy verdict as the dispatch guard.
import assert from "node:assert/strict";
import test from "node:test";

import { cleanText, DISPATCH_DELIVERY, isBanal, isPrivate, QUERY_CHARS, queryOf, recallEnabled, sha256Hex } from "./kb-recall-gate.mts";

// Assembled at run time, so this source never carries a privacy marker itself.
const MARKER = ["work", "credentials"].join("-");
const TAGGED = `<${"private"}>anything</${"private"}>`;

test("banal: empty, harness payloads, slash commands, short text, acknowledgements", () => {
  const banal = [
    "", "   ", "ok", "weiter", "los", "do it", "danke", "Ja.", "yes!", "thanks", "go", "done", "nein",
    "<system-reminder>reminder only</system-reminder>",
    "<task-notification><task-id>x</task-id><status>completed</status></task-notification>",
    "<ci-monitor-event>build failed on main for the third time today</ci-monitor-event>",
    "<command-name>/review</command-name><command-message>review</command-message><command-args>the whole branch please</command-args>",
    "<local-command-stdout>a long output that came from a local command run here</local-command-stdout>",
    "[Request interrupted by user for tool use]",
    "[SYSTEM NOTIFICATION - NOT USER INPUT] a background task finished with some long text after it",
    "/compact keep the decisions about the recall hooks and the tests",
    "fix it now please",
    "short but has five words",
    "ok ok, weiter, los, do it, danke, thanks, yes",
  ];
  for (const text of banal) assert.ok(isBanal(text), JSON.stringify(text));
  assert.ok(isBanal(123), "a non-string is banal");
});

test("not banal: real questions, and a short text with an issue key or page id", () => {
  const relevant = [
    "Why does the research-stop hook block my turn after a recall?",
    "OP-1617 status?", "#1031 why?", "what is 318341121",
    "- check the dispatch guard ordering against the hooks reference",
  ];
  for (const text of relevant) assert.ok(!isBanal(text), text);
});

test("a side-session notice is a harness payload; operator text after it is still searched", () => {
  const notice = "<side-sessions-event>A side session reported that the build of the parser finished with two warnings</side-sessions-event>";
  const reminder = "<system-reminder>the side sessions panel has new activity for this workspace</system-reminder>";
  const withAttributes = "<side-sessions-event session=\"s1\" kind=\"report\">The side session finished the review of the recall hooks</side-sessions-event>";
  for (const text of [notice, `${reminder}\n${notice}`, withAttributes]) {
    assert.ok(isBanal(text), JSON.stringify(text));
  }
  const question = "Why does the dispatch hook still search after a side session reported back?";
  assert.ok(!isBanal(`${notice}\n${question}`));
  assert.equal(cleanText(`${reminder}\n${notice}\n${question}`), question);
});

test("cleanText drops reminders, pasted markers, long fences, earlier recall and research-first lines", () => {
  const long = ["```", ...Array.from({ length: 25 }, (_, i) => `log ${i}`), "```"].join("\n");
  const short = "```\nconst a = 1;\n```";
  const raw = [
    "<system-reminder>reminder text</system-reminder>question about hooks",
    "<pasted_content id=1>", "pasted body", "</pasted_content>",
    long, short,
    "KB RECALL (backend=twg, hits=1):", "1 | evidence-verified | Old page",
    "RESEARCH FIRST (ROUTING.md, Evidence first): classify",
  ].join("\n");
  assert.equal(cleanText(raw), "question about hooks pasted body ``` const a = 1; ```");
});

test("queryOf cuts at a word boundary to 600 characters", () => {
  const query = queryOf(`${"word ".repeat(200)}tail`);
  assert.ok(query.length <= QUERY_CHARS && query.length > 590, String(query.length));
  assert.ok(query.endsWith("word"));
  assert.equal(queryOf("x".repeat(700)).length, QUERY_CHARS);
});

test("privacy is the dispatch guard's predicate on the raw text", () => {
  assert.ok(isPrivate(`look at ${MARKER} for the host`, { cwd: "/tmp" }));
  assert.ok(isPrivate(TAGGED, {}));
  assert.ok(!isPrivate("plain question about hook order", { cwd: "/tmp" }));
  assert.ok(!isPrivate("plain question", { cwd: "/tmp", privacy: true } as Record<string, unknown>), "a payload field cannot force privacy");
});

test("the kill switch and the delivery switch", () => {
  assert.equal(recallEnabled({}), true);
  assert.equal(recallEnabled({ KHEREP_RECALL: "OFF " }), false);
  assert.equal(recallEnabled({ KHEREP_RECALL: "on" }), true);
  assert.equal(DISPATCH_DELIVERY, "subagentStart", "issue #1039: the default is the SubagentStart delivery");
  assert.match(sha256Hex("x"), /^[0-9a-f]{64}$/);
});
