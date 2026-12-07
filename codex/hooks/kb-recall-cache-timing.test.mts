import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";

import { diagnosticCommand, diagnosticStderr } from "./kb-recall-cache-timing.fixture.mts";

const prefix = "kherep-acl-phase:";
const timed = (site: string, role: string, depth: string, ordinal: number, milliseconds: number,
  terminator: "\n" | "\r\n" = "\n") =>
  prefix + "timed:" + [site, role, depth, ordinal, milliseconds].join("/") + terminator;

test("timing markers preserve their stage across chunk boundaries and child termination", async t => {
  const unmarked: Buffer[] = [];
  const trace = diagnosticStderr(chunk => unmarked.push(chunk));
  const stages = timed("descriptor-binary", "base", "first", 1, 14) +
    timed("descriptor-decode", "base", "first", 2, 117);
  const child = spawn(process.execPath,
    ["--eval", "process.stderr.write(process.argv[1], () => process.stdout.write('ready')); setInterval(() => {}, 1000)", stages],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  t.after(() => child.kill());
  child.stderr.on("data", (chunk: Buffer) => {
    const mid = Math.floor(chunk.length / 2);
    trace.write(chunk.subarray(0, mid));
    trace.write(chunk.subarray(mid));
  });
  const closed = once(child, "close");
  const [ready] = await once(child.stdout, "data");
  assert.equal(String(ready), "ready");
  assert.equal(child.kill(), true);
  const [code, signal] = await closed;
  assert.equal(code, null);
  assert.equal(signal, "SIGTERM");
  trace.end();
  assert.deepEqual(trace.timing, ["1:descriptor-binary/base/first@14", "2:descriptor-decode/base/first@117"]);
  assert.equal(trace.timingCount, 2);
  assert.deepEqual(unmarked, []);
});

test("malformed timing or ordinary stderr reaches the guard byte for byte", () => {
  const unmarked: Buffer[] = [];
  const trace = diagnosticStderr(chunk => unmarked.push(chunk));
  const valid = timed("acl-retrieval", "leaf", "ancestor", 1, 10, "\r\n");
  const unknown = timed("unrecognized-site", "base", "first", 2, 11);
  const badOrdinal = timed("descriptor-decode", "base", "first", 3, 11);
  const backwards = timed("descriptor-policy", "base", "first", 2, 9);
  const pastCap = timed("descriptor-policy", "base", "first", 2, 60_001);
  const truncated = timed("descriptor-policy", "base", "first", 2, 12).trimEnd();
  const unexpected = Buffer.from([0xff, 0x00, 0x0a]);
  trace.write(Buffer.from(valid + unknown + badOrdinal + backwards + pastCap));
  trace.write(unexpected);
  trace.write(Buffer.from(truncated));
  trace.end();
  assert.deepEqual(trace.timing, ["1:acl-retrieval/leaf/ancestor@10"]);
  assert.deepEqual(Buffer.concat(unmarked),
    Buffer.concat([Buffer.from(unknown + badOrdinal + backwards + pastCap), unexpected, Buffer.from(truncated)]));
});

test("the diagnostic keeps the last bounded timing window", () => {
  const unmarked: Buffer[] = [];
  const trace = diagnosticStderr(chunk => unmarked.push(chunk));
  for (let ordinal = 1; ordinal <= 40; ordinal++) {
    trace.write(Buffer.from(timed("acl-retrieval", "slot", "ancestor", ordinal, ordinal)));
  }
  const overflow = timed("acl-retrieval", "slot", "ancestor", 41, 41);
  trace.write(Buffer.from(overflow));
  trace.write(Buffer.from(prefix + "ready-to-reply\n"));
  trace.end();
  assert.equal(trace.timingCount, 40);
  assert.equal(trace.timing.length, 8);
  assert.equal(trace.timing.at(0), "33:acl-retrieval/slot/ancestor@33");
  assert.equal(trace.timing.at(-1), "40:acl-retrieval/slot/ancestor@40");
  assert.deepEqual(trace.phases, ["ready-to-reply"]);
  assert.equal(Buffer.concat(unmarked).toString(), overflow);
});

test("repeated legacy markers reach the guard unchanged", () => {
  const unmarked: Buffer[] = [];
  const trace = diagnosticStderr(chunk => unmarked.push(chunk));
  const first = prefix + "entered\n";
  const duplicate = prefix + "entered\r\n";
  trace.write(Buffer.from(first + duplicate + prefix + "ready-to-reply\n"));
  trace.end();
  assert.deepEqual(trace.phases, ["entered", "ready-to-reply"]);
  assert.equal(Buffer.concat(unmarked).toString(), duplicate);
});

test("a recognized cache command with missing timing anchors is distinguished from an unrelated command", () => {
  const windows = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const common = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];
  const cacheIdentity = "function CheckPath($target, $leaf) {}\nthrow 'unsafe cache target'\nthrow 'unsafe cache input'";
  assert.equal(diagnosticCommand(windows, [...common, cacheIdentity]).kind, "instrumentation-unavailable");
  assert.equal(diagnosticCommand(windows, [...common, "exit 0"]).kind, "unrelated");
});
