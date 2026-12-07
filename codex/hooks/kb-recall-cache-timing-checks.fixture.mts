import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";

import { diagnosticCommand, diagnosticStderr } from "./kb-recall-cache-timing.fixture.mts";

const prefix = "kherep-acl-phase:";
const timed = (site: string, role: string, depth: string, ordinal: number, milliseconds: number,
  terminator: "\n" | "\r\n" = "\n") =>
  prefix + "timed:" + [site, role, depth, ordinal, milliseconds].join("/") + terminator;

test("leaf ancestor marks bracket binary serialization before descriptor decoding", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./kb-recall-cache.mts", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const script = source.match(/const WINDOWS_CACHE_ACL = String\.raw\x60([\s\S]+?)\n\x60;/)?.[1];
  assert.ok(script);
  const command = diagnosticCommand("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]);
  assert.equal(command.kind, "instrumented");
  const lines = command.args(0).at(-1)?.split("\n") ?? [];
  const start = lines.findIndex(line => line.includes("Write-KherepDiagTick 'acl-retrieval'"));
  const returned = lines.findIndex(line => line.includes("Write-KherepDiagTick 'acl-retrieval-return'"));
  const binary = lines.findIndex(line => line.includes("= $acl.GetSecurityDescriptorBinaryForm()"));
  const binaryReturned = lines.findIndex(line => line.includes("Write-KherepDiagTick 'descriptor-binary-return'"));
  const decode = lines.findIndex(line => line.includes("RawSecurityDescriptor]::new("));
  assert.ok(start >= 0 && returned > start && returned < binary && binary < binaryReturned && binaryReturned < decode);
  const decodeReturned = lines.findIndex(line => line.includes("Write-KherepDiagTick 'descriptor-decode-return'"));
  const policy = lines.findIndex(line => line.includes("$owners = $trusted"));
  assert.equal(decodeReturned, decode + 1, "selected after marker immediately follows constructor");
  assert.ok(decodeReturned < policy);
  assert.match(lines[decodeReturned], /kherepDiagRole -eq 'leaf'.+kherepDiagDepth -eq 'ancestor'.+\$depth -eq 5/);
  assert.equal(lines.filter(line => line.includes("Write-KherepDiagTick 'descriptor-decode-return'")).length, 1);
  assert.match(lines[binaryReturned], /kherepDiagRole -eq 'leaf'.+kherepDiagDepth -eq 'ancestor'/);
  assert.equal(lines[returned - 1]?.trim(), "}");
  assert.match(lines[returned], /kherepDiagRole -eq 'leaf'.+kherepDiagDepth -eq 'ancestor'/);
});

test("leaf ancestor timing needs adjacent matching retrieval and binary boundaries", () => {
  const forwarded: Buffer[] = [];
  const trace = diagnosticStderr(chunk => forwarded.push(chunk));
  const unpaired = timed("acl-retrieval-return", "leaf", "ancestor", 1, 10);
  const wrongRole = timed("acl-retrieval-return", "base", "ancestor", 2, 11);
  const wrongDepth = timed("acl-retrieval-return", "leaf", "first", 2, 11);
  const start = timed("acl-retrieval", "leaf", "ancestor", 1, 10);
  const returned = timed("acl-retrieval-return", "leaf", "ancestor", 2, 12);
  const duplicate = timed("acl-retrieval-return", "leaf", "ancestor", 3, 13);
  const earlyBinary = timed("descriptor-binary-return", "leaf", "ancestor", 2, 11);
  const binaryReturned = timed("descriptor-binary-return", "leaf", "ancestor", 3, 14);
  const duplicateBinary = timed("descriptor-binary-return", "leaf", "ancestor", 4, 15);
  const foreignBinary = timed("descriptor-binary-return", "parent", "ancestor", 3, 14);

  trace.write(Buffer.from(unpaired + start + earlyBinary + wrongRole + wrongDepth + returned + duplicate + foreignBinary + binaryReturned + duplicateBinary));
  trace.end();
  assert.deepEqual(trace.timing, [
    "1:acl-retrieval/leaf/ancestor@10", "2:acl-retrieval-return/leaf/ancestor@12", "3:descriptor-binary-return/leaf/ancestor@14",
  ]);
  assert.equal(Buffer.concat(forwarded).toString(), unpaired + earlyBinary + wrongRole + wrongDepth + duplicate + foreignBinary + duplicateBinary);
});

function priorAttempts(filler = 0): string {
  const lead = Array.from({ length: filler }, (_, i) => timed("acl-retrieval", "slot", "ancestor", i + 1, i + 1));
  const leaves = Array.from({ length: 5 }, (_, i) => {
    const first = filler + i * 3 + 1;
    return timed("acl-retrieval", "leaf", "ancestor", first, first) +
      timed("acl-retrieval-return", "leaf", "ancestor", first + 1, first + 1) +
      timed("descriptor-binary-return", "leaf", "ancestor", first + 2, first + 2);
  });
  return lead.concat(leaves).join("");
}

test("selected leaf ancestor retains before-only and paired state after owned child close", async t => {
  for (const paired of [false, true]) {
    const forwarded: Buffer[] = [];
    const trace = diagnosticStderr(chunk => forwarded.push(chunk));
    const markers = priorAttempts() + (paired ? timed("descriptor-decode-return", "leaf", "ancestor", 16, 16) : "");
    const child = spawn(process.execPath, ["--eval",
      "process.stderr.write(process.argv[1], () => process.stdout.write('ready')); setInterval(() => {}, 1000)", markers],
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
    assert.deepEqual(await closed, [null, "SIGTERM"]);
    trace.end();
    assert.equal(trace.binaryReturnCount, 5);
    assert.equal(trace.timingCount, paired ? 16 : 15);
    assert.equal(trace.timing.at(-1), paired ?
      "16:descriptor-decode-return/leaf/ancestor@16" : "15:descriptor-binary-return/leaf/ancestor@15");
    assert.deepEqual(forwarded, []);
  }
});

test("selected descriptor return requires the fifth adjacent binary return and leaves the reply slot", () => {
  const forwarded: Buffer[] = [];
  const trace = diagnosticStderr(chunk => forwarded.push(chunk));
  const early = timed("descriptor-decode-return", "leaf", "ancestor", 1, 1);
  const wrongRole = timed("descriptor-decode-return", "parent", "ancestor", 16, 16);
  const wrongDepth = timed("descriptor-decode-return", "leaf", "first", 16, 16);
  const valid = timed("descriptor-decode-return", "leaf", "ancestor", 16, 16);
  const repeated = timed("descriptor-decode-return", "leaf", "ancestor", 17, 17);
  trace.write(Buffer.from(early + priorAttempts() + wrongRole + wrongDepth + valid + repeated));
  trace.end();
  assert.equal(trace.timing.at(-1), "16:descriptor-decode-return/leaf/ancestor@16");
  assert.equal(Buffer.concat(forwarded).toString(), early + wrongRole + wrongDepth + repeated);

  const displaced = diagnosticStderr(chunk => forwarded.push(chunk));
  const next = timed("acl-retrieval", "leaf", "ancestor", 16, 16);
  displaced.write(Buffer.from(priorAttempts() + next + repeated));
  assert.equal(displaced.timing.at(-1), "16:acl-retrieval/leaf/ancestor@16");
  assert.equal(forwarded.at(-1)?.toString(), repeated);

  const atLimit = diagnosticStderr(chunk => forwarded.push(chunk));
  const overflow = timed("descriptor-decode-return", "leaf", "ancestor", 40, 40);
  const reply = timed("reply", "setup", "outside", 40, 41);
  atLimit.write(Buffer.from(priorAttempts(24) + overflow + reply));
  atLimit.end();
  assert.equal(atLimit.timingCount, 40);
  assert.deepEqual(atLimit.timing.slice(-2), ["39:descriptor-binary-return/leaf/ancestor@39", "40:reply/setup/outside@41"]);
  assert.equal(forwarded.at(-1)?.toString(), overflow);
});
