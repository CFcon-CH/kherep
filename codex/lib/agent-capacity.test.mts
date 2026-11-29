import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkAdvisorCapacity, planAdvisorCapacity } from "./agent-capacity.mts";

const managed = { status: "managed", maxDepth: 5, maxThreads: 8, concurrencyKey: "max_threads" };

test("adds one agents section without changing root or nested profile settings", () => {
  const before = 'model = "synthetic"\n\n[profiles.synthetic.agents]\nmax_depth = 1\n';
  const result = planAdvisorCapacity(before);
  assert.equal(result.config, before + '\n[agents]\nmax_depth = 5\nmax_threads = 8\n');
  assert.deepEqual(result.receipt, managed);
  assert.deepEqual(planAdvisorCapacity(result.config), result);
});

test("raises lower scalars and keeps CRLF, comments, indentation and agents.enabled", () => {
  const before = '[ "agents" ] # line\r\n\tenabled = false\r\n  "max_depth" = 2 # depth\r\nmax_threads\t=\t1\t# threads\r\n';
  const result = planAdvisorCapacity(before);
  assert.equal(result.config, before.replace("2 # depth", "5 # depth").replace("1\t# threads", "8\t# threads"));
  assert.deepEqual(result.receipt, managed);
});

test("preserves higher exact integer text and native concurrency spelling", () => {
  const before = "[agents]\nmax_depth = +1_024 # keep\nmax_concurrent_threads_per_session = 0x10\n";
  const result = planAdvisorCapacity(before);
  assert.equal(result.config, before);
  assert.deepEqual(result.receipt, { status: "managed", maxDepth: 1024, maxThreads: 16, concurrencyKey: "max_concurrent_threads_per_session" });
});

test("repairs root dotted keys and fills only the missing setting in their format", () => {
  const before = "# operator\n'agents' . \"max_concurrent_threads_per_session\" = 2 # preserve\nagents.enabled = false\n[other]\nvalue = 7\n";
  const result = planAdvisorCapacity(before);
  assert.equal(result.config, "agents.max_depth = 5\n" + before.replace("2 # preserve", "8 # preserve"));
  assert.deepEqual(result.receipt, { ...managed, concurrencyKey: "max_concurrent_threads_per_session" });
});

test("ignores apparent top-level settings inside multiline strings and nested tables", () => {
  const before = 'value = """\n[agents]\nmax_depth = 1\n"""\n[agents.example]\nconfig_file = "example.toml"\n';
  assert.equal(planAdvisorCapacity(before).config, before + "\n[agents]\nmax_depth = 5\nmax_threads = 8\n");
});

test("refuses aliases, duplicate keys, inline or array agents, and malformed values", () => {
  for (const config of [
    "[agents]\nmax_threads=8\nmax_concurrent_threads_per_session=8\n",
    "[agents]\nmax_depth=5\nmax_depth=9\n",
    "agents.max_depth=2\n[agents]\nmax_threads=12\n",
    "agents={max_depth=1}\n", "[[agents]]\nmax_depth=1\n",
    "[agents.max_depth]\nvalue=3\n", 'agents.max_depth = "5"\n',
    "agents.max_depth = 1.5\n", "agents.max_depth = -2\n", "[agents]\n[agents]\n",
  ]) assert.throws(() => planAdvisorCapacity(config), /advisor-capacity-unsupported-config/, config);
});

test("preserve mode keeps even unsupported operator forms and records explicit opt-out", () => {
  const before = "agents = { enabled = false, max_depth = 2 }\n";
  assert.deepEqual(planAdvisorCapacity(before, true), { config: before, receipt: { status: "opted-out" } });
});

test("read-only verification detects missing, drifted, legacy and opted-out receipts", (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-capacity-check-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, "orchestra"));
  const file = path.join(home, "config.toml");
  const receipt = path.join(home, "orchestra", "parity-receipt.json");
  fs.writeFileSync(file, "[agents]\nmax_depth=5\nmax_threads=8\n");
  assert.equal(checkAdvisorCapacity(home).status, "drift");
  fs.writeFileSync(receipt, JSON.stringify({ schemaVersion: 1 }));
  assert.deepEqual(checkAdvisorCapacity(home), { status: "unmanaged" });
  fs.writeFileSync(receipt, JSON.stringify({ advisorCapacity: managed }));
  assert.deepEqual(checkAdvisorCapacity(home), managed);
  const previous = fs.readFileSync(receipt);
  fs.writeFileSync(file, "[agents]\nmax_depth=7\nmax_threads=8\n");
  assert.equal(checkAdvisorCapacity(home).status, "drift");
  assert.deepEqual(fs.readFileSync(receipt), previous);
  fs.writeFileSync(receipt, JSON.stringify({ advisorCapacity: { status: "opted-out" } }));
  assert.deepEqual(checkAdvisorCapacity(home), { status: "opted-out" });
});
