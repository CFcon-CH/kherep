import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { advisorCapacityOptedOut, checkAdvisorCapacity, planAdvisorCapacity } from "./agent-capacity.mts";

const managed = { status: "managed", maxDepth: 5, maxThreads: 8, concurrencyKey: "max_threads" } as const;

function region(key: "depth" | "concurrency", line: string, eol = "\n") {
  return ["# >>> Kherep Codex Advisor Capacity " + key + " >>>", line,
    "# <<< Kherep Codex Advisor Capacity " + key + " <<<", ""].join(eol);
}

test("appends marked capacity in a plain table after the exact operator prefix", () => {
  const before = 'model = "synthetic"\n\n[profiles.synthetic.agents]\nmax_depth = 1\n';
  const result = planAdvisorCapacity(before);
  assert.equal(result.config, before + "\n[agents]\n" + region("depth", "max_depth = 5") + region("concurrency", "max_threads = 8"));
  assert.deepEqual(result.receipt, managed);
  assert.deepEqual(planAdvisorCapacity(result.config), result);
});

test("adopts lower scalars in place with CRLF, comments and surrounding operator keys", () => {
  const before = '[ "agents" ] # line\r\n  "max_depth" = 2 # depth\r\n\tenabled = false\r\nmax_threads\t=\t1\t# threads\r\n';
  const result = planAdvisorCapacity(before);
  assert.equal(result.config, '[ "agents" ] # line\r\n' + region("depth", '  "max_depth" = 5 # depth', "\r\n") +
    "\tenabled = false\r\n" + region("concurrency", "max_threads\t=\t8\t# threads", "\r\n"));
  assert.deepEqual(result.receipt, managed);
});

test("adopts higher exact integer text and native concurrency spelling", () => {
  const before = "[agents]\nmax_depth = +1_024 # keep\nmax_concurrent_threads_per_session = 0x10\n";
  const result = planAdvisorCapacity(before);
  assert.equal(result.config, "[agents]\n" + region("depth", "max_depth = +1_024 # keep") + region("concurrency", "max_concurrent_threads_per_session = 0x10"));
  assert.deepEqual(result.receipt, { status: "managed", maxDepth: 1024, maxThreads: 16, concurrencyKey: "max_concurrent_threads_per_session" });
});

test("wraps root dotted keys and fills only the missing setting at the root", () => {
  const tail = "[other]\nvalue = 7\n";
  const before = "# operator\n'agents' . \"max_concurrent_threads_per_session\" = 2 # preserve\nagents.enabled = false\n" + tail;
  const result = planAdvisorCapacity(before);
  assert.equal(result.config, "# operator\n" + region("concurrency", "'agents' . \"max_concurrent_threads_per_session\" = 8 # preserve") +
    "agents.enabled = false\n" + region("depth", "agents.max_depth = 5") + tail);
  assert.deepEqual(result.receipt, { ...managed, concurrencyKey: "max_concurrent_threads_per_session" });
});

test("ignores apparent settings and marks inside multiline strings and nested tables", () => {
  const before = 'value = """\n' + region("depth", 'max_depth = 1') +
    '"""\n[agents.example]\nconfig_file = "example.toml"\n';
  assert.equal(planAdvisorCapacity(before).config, before + "\n[agents]\n" + region("depth", "max_depth = 5") +
    region("concurrency", "max_threads = 8"));
});

test("refuses aliases, duplicate keys, inline or array agents, and malformed values", () => {
  for (const config of [
    "[agents]\nmax_threads=8\nmax_concurrent_threads_per_session=8\n",
    "[agents]\nmax_depth=5\nmax_depth=9\n",
    "agents.max_depth=2\n[agents]\nmax_threads=12\n",
    "agents={max_depth=1}\n", "[[agents]]\nmax_depth=1\n",
    "[agents.max_depth]\nvalue=3\n", 'agents.max_depth = "5"\n',
    "agents.max_depth = 1.5\n", "agents.max_depth = -2\n", "[agents]\n[agents]\n",
    region("depth", "agents.max_threads=8"),
    region("depth", "agents.max_depth=5") + region("depth", "# duplicate"),
    region("depth", "agents.max_depth=5").replace("depth >>>", "depth >>"),
    "# >>> Kherep Codex Advisor Capacity depth >>>\n[agents]\nmax_depth=5\n# <<< Kherep Codex Advisor Capacity depth <<<\n",
  ]) assert.throws(() => planAdvisorCapacity(config), /advisor-capacity-unsupported-config/, config);
});

test("keeps a leading BOM and first-line schema across supported capacity layouts", () => {
  const schema = "#:schema https://example.invalid/codex.schema.json\r\n";
  for (const source of ["model = 'synthetic'\r\n", "[agents]\r\nmax_depth=2\r\n", "agents.max_depth=2\r\n"]) {
    for (const prefix of ["\ufeff" + schema, "\ufeff", schema]) {
      const config = prefix + source;
      const result = planAdvisorCapacity(config);
      assert.ok(result.config.startsWith(prefix));
      assert.equal(result.config.indexOf("\ufeff"), prefix.startsWith("\ufeff") ? 0 : -1);
      assert.deepEqual(result.receipt, managed);
      assert.deepEqual(planAdvisorCapacity(result.config), result);
      assert.deepEqual(planAdvisorCapacity(config, true), { config, receipt: { status: "opted-out" } });
    }
  }
});

test("capacity-looking remarks are operator comments unless the marker line is exact", () => {
  const comments = "# Kherep Codex Advisor Capacity is documented below\n# >>> Kherep Codex Advisor Capacity depth >>> (example)\n";
  const result = planAdvisorCapacity(comments + "[agents]\nmax_depth=5\nmax_threads=8\n");
  assert.ok(result.config.startsWith(comments));
  assert.deepEqual(result.receipt, managed);
});

test("recovers a deleted scalar inside its exact empty region and refuses ambiguous claims", () => {
  const root = "model = \"synthetic\"\n" + region("depth", "") + "agents.enabled = false\n";
  const recovered = planAdvisorCapacity(root);
  assert.ok(recovered.config.startsWith(root.replace(region("depth", ""), region("depth", "agents.max_depth = 5"))));
  assert.deepEqual(planAdvisorCapacity(recovered.config), recovered);
  const table = "[agents]\r\n" + region("concurrency", "", "\r\n") + "enabled = false\r\n";
  const repaired = planAdvisorCapacity(table);
  assert.ok(repaired.config.includes(region("concurrency", "max_threads = 8", "\r\n") + "enabled = false\r\n"));
  assert.deepEqual(planAdvisorCapacity(repaired.config), repaired);
  for (const config of [
    "[agents]\nmax_depth = 7\n" + region("depth", ""),
    "[operator]\n" + region("depth", ""),
    "# >>> Kherep Codex Advisor Capacity depth >>\n[agents]\n",
    "[agents]\n" + region("depth", "# operator content"),
  ]) assert.throws(() => planAdvisorCapacity(config), /advisor-capacity-unsupported-config.*(?:review|restore|remove|repair)/i);
});

test("preserve mode keeps an unsupported operator form and records explicit opt-out", () => {
  const before = "agents = { enabled = false, max_depth = 2 }\n";
  assert.deepEqual(planAdvisorCapacity(before, true), { config: before, receipt: { status: "opted-out" } });
});

test("read-only capacity verifies version and floors, accepts higher values and follows the configured home link", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-capacity-check-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), link = path.join(root, "home-link");
  fs.mkdirSync(path.join(home, "orchestra"), { recursive: true });
  fs.symlinkSync(home, link, process.platform === "win32" ? "junction" : "dir");
  const config = path.join(home, "config.toml");
  const receipt = path.join(home, "orchestra", "parity-receipt.json");
  fs.writeFileSync(config, "[agents]\nmax_depth=5\nmax_threads=8\n");
  assert.equal(checkAdvisorCapacity(home).status, "drift");
  fs.writeFileSync(receipt, JSON.stringify({ schemaVersion: 1 }));
  assert.deepEqual(checkAdvisorCapacity(home), { status: "unmanaged" });
  fs.writeFileSync(receipt, JSON.stringify({ schemaVersion: 2, advisorCapacity: managed }));
  assert.deepEqual(checkAdvisorCapacity(home), { status: "drift", reason: "receipt-invalid" });
  fs.writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, advisorCapacity: managed }));
  assert.deepEqual(checkAdvisorCapacity(link), managed);
  const before = fs.readFileSync(receipt);
  fs.writeFileSync(config, "[agents]\nmax_depth=7\nmax_concurrent_threads_per_session=9\n");
  assert.deepEqual(checkAdvisorCapacity(home), { ...managed, maxDepth: 7, maxThreads: 9, concurrencyKey: "max_concurrent_threads_per_session" });
  assert.equal(checkAdvisorCapacity(home, managed).status, "drift");
  fs.writeFileSync(config, "[agents]\nmax_depth=4\nmax_threads=8\n");
  assert.equal(checkAdvisorCapacity(home).status, "drift");
  assert.deepEqual(fs.readFileSync(receipt), before);
  fs.writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, advisorCapacity: { status: "opted-out" } }));
  assert.deepEqual(checkAdvisorCapacity(home), { status: "opted-out" });
  assert.equal(advisorCapacityOptedOut(link), true);
});

test("implicit opt-out lookup refuses an unreadable or malformed existing receipt", (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-capacity-intent-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(advisorCapacityOptedOut(path.join(home, "fresh-home")), false);
  const receipt = path.join(home, "orchestra", "parity-receipt.json");
  assert.equal(advisorCapacityOptedOut(home), false);
  fs.mkdirSync(path.dirname(receipt));
  fs.writeFileSync(receipt, '{"schemaVersion":1}');
  assert.equal(advisorCapacityOptedOut(home), false);
  fs.writeFileSync(receipt, "{ synthetic broken receipt");
  assert.throws(() => advisorCapacityOptedOut(home), /advisor-capacity-intent-unavailable/);
  fs.unlinkSync(receipt);
  fs.mkdirSync(receipt);
  assert.throws(() => advisorCapacityOptedOut(home), /advisor-capacity-intent-unavailable/);
});

test("capacity readers refuse a linked receipt parent even when the receipt is absent", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-capacity-linked-parent-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), outside = path.join(root, "outside");
  fs.mkdirSync(home);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(home, "orchestra"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => advisorCapacityOptedOut(home), /advisor-capacity-intent-unavailable/);
  assert.deepEqual(checkAdvisorCapacity(home), { status: "drift", reason: "target-unreadable" });
});

test("capacity receipts round-trip exact TOML integers beyond safe JSON numbers", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-capacity-exact-counts-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, "config.toml");
  const receipt = path.join(home, "orchestra", "parity-receipt.json");
  const expected = { ...managed, maxDepth: "9007199254740992", maxThreads: "9223372036854775807" };
  const planned = planAdvisorCapacity("[agents]\nmax_depth = 9007199254740992\nmax_threads = 9223372036854775807\n");
  assert.deepEqual(planned.receipt, expected);

  fs.mkdirSync(path.dirname(receipt));
  fs.writeFileSync(config, planned.config);
  fs.writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, advisorCapacity: planned.receipt }));
  assert.deepEqual(checkAdvisorCapacity(home, expected), expected);

  for (const maxDepth of ["9007199254740991", "9223372036854775808"]) {
    fs.writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, advisorCapacity: { ...expected, maxDepth } }));
    assert.deepEqual(checkAdvisorCapacity(home), { status: "drift", reason: "receipt-invalid" }, maxDepth);
  }
});
