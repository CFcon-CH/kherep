import assert from "node:assert/strict";
import { test } from "node:test";

import { advisorCapacityFragments, managed, planAdvisorCapacity, THREADS } from "./agent-capacity-config.mts";

const INVALID = /^Error: advisor-capacity-unsupported-config: /;
const INTRO = "# Managed Kherep Codex Maestro parity projection.";
const placement = { start: "# >>> synthetic managed >>>", end: "# <<< synthetic managed <<<" };

function region(key: "depth" | "concurrency", line: string, eol = "\n", final = eol) {
  return ["# >>> Kherep Codex Advisor Capacity " + key + " >>>", line,
    "# <<< Kherep Codex Advisor Capacity " + key + " <<<"].join(eol) + final;
}

test("raises a low value inside existing marks in place", () => {
  const before = "[agents]\n" + region("depth", "max_depth = 2 # low") + region("concurrency", "max_threads = 3");
  const result = planAdvisorCapacity(before);
  assert.equal(result.config, "[agents]\n" + region("depth", "max_depth = 5 # low") + region("concurrency", "max_threads = 8"));
  assert.deepEqual(result.receipt, managed(5n, 8n, "max_threads"));
});

test("wraps a final line without a newline and keeps it without one", () => {
  const result = planAdvisorCapacity("[agents]\nmax_depth = 7");
  assert.equal(result.config, "[agents]\n" + region("concurrency", "max_threads = 8") + region("depth", "max_depth = 7", "\n", ""));
  assert.deepEqual(result.receipt, { status: "managed", maxDepth: 7, maxThreads: 8, concurrencyKey: "max_threads" });
});

test("reports counts beyond the safe integer range as decimal strings", () => {
  assert.deepEqual(managed(1n << 60n, 9n, THREADS),
    { status: "managed", maxDepth: "1152921504606846976", maxThreads: 9, concurrencyKey: THREADS });
  const result = planAdvisorCapacity("[agents]\nmax_depth = 9_223_372_036_854_775_807\nmax_threads = 8\n");
  assert.deepEqual(result.receipt, { status: "managed", maxDepth: "9223372036854775807", maxThreads: 8, concurrencyKey: "max_threads" });
});

test("starts a fresh table at the start of an empty file and after a final line without a newline", () => {
  const regions = region("depth", "max_depth = 5") + region("concurrency", "max_threads = 8");
  assert.equal(planAdvisorCapacity("").config, "[agents]\n" + regions);
  assert.equal(planAdvisorCapacity('model = "synthetic"').config, 'model = "synthetic"\n\n[agents]\n' + regions);
  assert.equal(planAdvisorCapacity("﻿").config, "﻿[agents]\n" + regions);
});

test("places a fresh table just before the parity introduction when a placement is given", () => {
  const before = ["# operator", placement.start, INTRO, "", "[features]", "x = 1", placement.end, ""].join("\n");
  const result = planAdvisorCapacity(before, false, placement);
  assert.equal(result.config, ["# operator", placement.start, "[agents]", ""].join("\n")
    + region("depth", "max_depth = 5") + region("concurrency", "max_threads = 8") + "\n" + before.slice(before.indexOf(INTRO)));
  assert.deepEqual(planAdvisorCapacity(result.config, false, placement), result, "the placed table is stable");
});

test("refuses a placement without exactly one introduction followed by a table", () => {
  for (const config of [
    [placement.start, "[features]", placement.end, ""].join("\n"),
    [placement.start, INTRO, INTRO, "[features]", placement.end, ""].join("\n"),
    [placement.start, INTRO, "x = 1", placement.end, ""].join("\n"),
    [placement.start, INTRO, "x = 1", "[features]", placement.end, ""].join("\n"),
    [INTRO, "[features]", ""].join("\n"),
  ]) {
    assert.throws(() => planAdvisorCapacity(config, false, placement), INVALID, config);
  }
});

test("refuses limit values that are not one bare integer token", () => {
  for (const config of ["[agents]\nmax_depth = 5 6\n", "[agents]\nmax_depth =\n", "[agents]\nmax_threads = -1\n",
    "[agents]\nmax_threads = 9223372036854775808\n", "[agents]\nmax_depth = 01\n"]) {
    assert.throws(() => planAdvisorCapacity(config), INVALID, config);
  }
});

test("refuses marks that do not wrap exactly their own limit", () => {
  for (const config of [
    "[agents]\n" + region("depth", "max_depth = 5").replace(/\n# <<<.*\n$/, "\n"),
    "[agents]\n" + region("depth", "enabled = true"),
    "[agents]\n" + region("depth", "") + "max_depth = 5\n",
    "[agents]\n" + region("depth", "max_threads = 8"),
    "[agents]\n" + region("depth", "max_depth = 5") + region("depth", "max_depth = 5"),
    "[agents]\n# >>> Kherep Codex Advisor Capacity depth\nmax_depth = 5\n",
    region("depth", "max_depth = 5") + "[agents]\n",
  ]) {
    assert.throws(() => planAdvisorCapacity(config), INVALID, config);
  }
});

test("fills an empty marked region at the root with dotted keys", () => {
  const before = region("depth", "") + "[other]\nvalue = 1\n";
  const result = planAdvisorCapacity(before);
  assert.equal(result.config, region("depth", "agents.max_depth = 5")
    + region("concurrency", "agents.max_threads = 8") + "[other]\nvalue = 1\n");
});

test("advisorCapacityFragments re-anchors known parity fragments only behind a generated table", () => {
  const head = [placement.start, "[agents]", ""].join("\n") + region("depth", "max_depth = 5") + region("concurrency", "max_threads = 8") + "\n";
  const tail = [INTRO, "[features]", "x = 1", placement.end, ""].join("\n");
  const known = ["  " + INTRO + "\nfragment = 1\n", "[other]\n"];
  assert.deepEqual(advisorCapacityFragments("﻿" + head + tail, placement, known),
    [head.slice(placement.start.length + 1) + INTRO + "\nfragment = 1\n"]);
  for (const config of [
    placement.start + "\n" + head + tail,
    head.replace("[agents]", "[agents] # note") + tail,
    head.replace(region("concurrency", "max_threads = 8"), "max_threads = 8\n") + tail,    head.replace("[agents]\n", "[agents]\nenabled = true\n") + tail,
    head.replace("<<<\n\n", "<<<\n") + tail,
    head + tail.replace(INTRO, INTRO + "\n" + INTRO),
    head + tail + placement.end + "\n",
    head.replace(placement.start, placement.start + "\nnote = 1") + tail,
    [placement.start, "[agents]", "max_depth = 5", "max_threads = 8", "", tail].join("\n"),
    "[agents]\nmax_depth = 5 6\n",
    'model = "synthetic"\n',
  ]) {
    assert.deepEqual(advisorCapacityFragments(config, placement, known), [], config);
  }
});
