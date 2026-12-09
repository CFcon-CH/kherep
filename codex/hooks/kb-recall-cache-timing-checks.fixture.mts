import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { test, type TestContext } from "node:test";

import { observeRawWindowsAclClose } from "./kb-recall-cache-close.fixture.mts";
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
  const policyEnter = lines.findIndex(line => line.includes("Write-KherepDiagTick 'descriptor-policy-enter'"));
  const policyReturn = lines.findIndex(line => line.includes("Write-KherepDiagTick 'descriptor-policy-return'"));
  const advance = lines.findIndex(line => line.trim() === "if ($isRoot) { return }");
  assert.ok(decodeReturned < policyEnter && policyEnter + 1 === policy && policy < policyReturn);
  assert.equal(policyReturn + 1, advance, "return before root return or parent advance");
  assert.match(lines[policyEnter], /\$create.+kherepDiagRole -eq 'leaf'.+kherepDiagDepth -eq 'ancestor'.+\$depth -eq 5.+kherepDiagOrdinal -le 36/);
  assert.match(lines[policyReturn], /\$kherepDiagPolicyPair/);
  assert.match(lines[decodeReturned], /kherepDiagRole -eq 'leaf'.+kherepDiagDepth -eq 'ancestor'.+\$depth -eq 5/);
  assert.equal(lines.filter(line => line.includes("Write-KherepDiagTick 'descriptor-decode-return'")).length, 1);
  assert.match(lines[binaryReturned], /kherepDiagRole -eq 'leaf'.+kherepDiagDepth -eq 'ancestor'/);
  assert.equal(lines[returned - 1]?.trim(), "}");
  assert.match(lines[returned], /kherepDiagRole -eq 'leaf'.+kherepDiagDepth -eq 'ancestor'/);

  const leafCheck = lines.findIndex(line => line.endsWith("; CheckPath $leaf $leaf"));
  const leafReturn = lines.findIndex(line => line.includes("Write-KherepDiagTick 'leaf-check-return'"));
  const slotCheck = lines.findIndex(line => line.includes("$slotEntries = [IO.Directory]::GetFileSystemEntries"));
  const create = lines.findIndex(line => line.trim() === "if ($create) {");
  const slotResult = lines.findIndex(line => line.includes("$slotPresent = $slotEntries.Length -eq 1"));
  const slotPredicate = lines.findIndex(line => line.includes("if (-not $create -or $slotPresent)"));
  const reply = lines.findIndex(line => line.includes("Write-KherepDiagTick 'reply'"));
  assert.ok(leafCheck >= 0 && leafReturn < create && create < slotCheck && slotCheck < slotResult
    && slotResult < slotPredicate && slotPredicate < reply);
  assert.equal(lines.filter(line => line.includes("[IO.Directory]::GetFileSystemEntries")).length, 1);
  assert.match(lines[slotCheck - 1], /slot-test:.*'before'/);
  assert.match(lines[slotResult + 1], /if \(\$slotPresent\) \{ 'present' \} else \{ 'absent' \}/);
  assert.match(lines[slotResult + 2], /slot-test:.*\$kherepDiagSlotState/);
  assert.equal(lines[slotResult + 3]?.trim(), "}", "only writes probe for slot existence");
  assert.equal(leafReturn, leafCheck + 1, "the reserved marker follows the outer leaf check before slot work");
  assert.match(lines[leafReturn], /kherepDiagRole = 'leaf'.+kherepDiagDepth = 'outside'/);
  assert.match(lines[leafReturn + 1], /\$file = \[IO.Path\]::Combine/);
  assert.equal(lines.filter(line => line.includes("Write-KherepDiagTick 'leaf-check-return'")).length, 1);
  assert.ok(lines.some(line => /'reply'\) \{ 40 \}.+'leaf-check-return'\) \{ 39 \} else \{ 38 \}/.test(line)));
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

test("write slot observations keep both results bounded beside the reserved reply", () => {
  const slot = (stage: string, ms: number) => prefix + "slot-test:" + stage + "/" + ms + "\n";
  for (const state of ["present", "absent"]) {
    const forwarded: Buffer[] = [];
    const trace = diagnosticStderr(chunk => forwarded.push(chunk));
    const early = slot("before", 1);
    const unpaired = slot(state, 40);
    const before = slot("before", 40);
    const backward = slot(state, 39);
    const oversized = slot(state, 60_001);
    const after = slot(state, 41);
    const duplicate = slot(state, 42);
    const late = slot("before", 43);
    trace.write(Buffer.from(early + priorAttempts(23) + timed("leaf-check-return", "leaf", "outside", 39, 39)));
    trace.write(Buffer.from(unpaired + before + backward + oversized + after + duplicate));
    trace.write(Buffer.from(prefix + "ready-to-reply\n" + timed("reply", "setup", "outside", 40, 42) + late));
    trace.end();

    assert.deepEqual(trace.slotTest, ["before@40", state + "@41"]);
    assert.equal(trace.timingCount, 40);
    assert.equal(trace.timing.length, 8);
    assert.deepEqual(trace.timing.slice(-2), ["39:leaf-check-return/leaf/outside@39", "40:reply/setup/outside@42"]);
    assert.deepEqual(trace.phases, ["ready-to-reply"]);
    assert.equal(Buffer.concat(forwarded).toString(), early + unpaired + backward + oversized + duplicate + late);
  }

  const incomplete = diagnosticStderr(() => assert.fail("valid before marker was forwarded"));
  incomplete.write(Buffer.from(timed("leaf-check-return", "leaf", "outside", 1, 1) + slot("before", 2)));
  incomplete.end();
  assert.deepEqual(incomplete.slotTest, ["before@2"]);
});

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
  const overflow = timed("descriptor-decode-return", "leaf", "ancestor", 39, 39);
  const leafReturn = timed("leaf-check-return", "leaf", "outside", 39, 40);
  const reply = timed("reply", "setup", "outside", 40, 41);
  atLimit.write(Buffer.from(priorAttempts(23) + overflow + leafReturn + reply));
  atLimit.end();
  assert.equal(atLimit.timingCount, 40);
  assert.deepEqual(atLimit.timing.slice(-3), ["38:descriptor-binary-return/leaf/ancestor@38",
    "39:leaf-check-return/leaf/outside@40", "40:reply/setup/outside@41"]);
  assert.equal(forwarded.at(-1)?.toString(), overflow);
});

test("fifth leaf policy accepts adjacent enter and return while preserving the reply slot", () => {
  const forwarded: Buffer[] = [];
  const trace = diagnosticStderr(chunk => forwarded.push(chunk));
  const decode = timed("descriptor-decode-return", "leaf", "ancestor", 36, 40);
  const enter = timed("descriptor-policy-enter", "leaf", "ancestor", 37, 41);
  const leave = timed("descriptor-policy-return", "leaf", "ancestor", 38, 42);
  const leafReturn = timed("leaf-check-return", "leaf", "outside", 39, 42);
  const reply = timed("reply", "setup", "outside", 40, 43);
  trace.write(Buffer.from(priorAttempts(20) + decode + enter + leave + leafReturn + reply));
  trace.end();
  assert.equal(trace.timingCount, 40);
  assert.equal(trace.binaryReturnCount, 5);
  assert.deepEqual(trace.timing.slice(-5), [
    "36:descriptor-decode-return/leaf/ancestor@40", "37:descriptor-policy-enter/leaf/ancestor@41",
    "38:descriptor-policy-return/leaf/ancestor@42", "39:leaf-check-return/leaf/outside@42", "40:reply/setup/outside@43",
  ]);
  assert.deepEqual(forwarded, []);
});

test("fifth leaf policy refuses malformed, missing and over-budget returns", () => {
  const forwarded: Buffer[] = [];
  const trace = diagnosticStderr(chunk => forwarded.push(chunk));
  const decode = timed("descriptor-decode-return", "leaf", "ancestor", 36, 40);
  const early = timed("descriptor-policy-return", "leaf", "ancestor", 37, 41);
  const enter = timed("descriptor-policy-enter", "leaf", "ancestor", 37, 41);
  const wrong = timed("descriptor-policy-return", "leaf", "first", 38, 42);
  const backwards = timed("descriptor-policy-return", "leaf", "ancestor", 38, 40);
  const incomplete = timed("descriptor-policy-return", "leaf", "ancestor", 38, 42).trimEnd();
  trace.write(Buffer.from(priorAttempts(20) + decode + early + enter + wrong + backwards + incomplete));
  trace.end();
  assert.equal(trace.timingCount, 37);
  assert.equal(trace.timing.at(-1), "37:descriptor-policy-enter/leaf/ancestor@41");
  assert.equal(Buffer.concat(forwarded).toString(), early + wrong + backwards + incomplete);

  const exhausted: Buffer[] = [];
  const atCap = diagnosticStderr(chunk => exhausted.push(chunk));
  const lateDecode = timed("descriptor-decode-return", "leaf", "ancestor", 38, 40);
  const lateEnter = timed("descriptor-policy-enter", "leaf", "ancestor", 39, 41);
  const lateReturn = timed("descriptor-policy-return", "leaf", "ancestor", 40, 42);
  const leafReturn = timed("leaf-check-return", "leaf", "outside", 39, 42);
  const reply = timed("reply", "setup", "outside", 40, 43);
  atCap.write(Buffer.from(priorAttempts(22) + lateDecode + lateEnter + lateReturn + leafReturn + reply));
  atCap.end();
  assert.equal(atCap.timingCount, 40);
  assert.deepEqual(atCap.timing.slice(-3), ["38:descriptor-decode-return/leaf/ancestor@40",
    "39:leaf-check-return/leaf/outside@42", "40:reply/setup/outside@43"]);
  assert.equal(Buffer.concat(exhausted).toString(), lateEnter + lateReturn);
});

const rawExecutable = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const rawArguments = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
  "function CheckPath($target, $leaf) { throw 'unsafe cache target' }"];

async function withFakeClose(t: TestContext, children: EventEmitter[],
  check: (probe: ReturnType<typeof observeRawWindowsAclClose>) => Promise<void>): Promise<void> {
  const probe = observeRawWindowsAclClose(t.mock, () => {
    const child = children.shift();
    assert.ok(child);
    return child as unknown as ChildProcess;
  });
  try {
    await check(probe);
    assert.equal(children.length, 0);
  } finally {
    probe.restore();
  }
}

test("raw physical close categories describe only the nullable event pair", async t => {
  const cases = [
    [0, null, "zero"], [1, null, "nonzero"], [null, "SIGTERM", "signal"], [null, null, "neither"],
    [0, "SIGTERM", "invalid"], [1.5, null, "invalid"], [null, "", "invalid"],
  ] as const;
  for (const [code, signal, category] of cases) {
    const child = new EventEmitter();
    await withFakeClose(t, [child], async probe => {
      spawn(rawExecutable, rawArguments);
      assert.equal(child.listenerCount("close"), 1);
      child.emit("close", code, signal);
      assert.deepEqual(await probe.wait(), { observed: true, status: "observed, wait=none", category });
    });
  }
});

test("raw physical close categories wait for only the first matching child and event", async t => {
  const first = new EventEmitter();
  const unrelated = new EventEmitter();
  const later = new EventEmitter();
  await withFakeClose(t, [unrelated, first, later], async probe => {
    assert.deepEqual(await probe.wait(), { observed: false, status: "child-not-started", category: "unavailable" });
    spawn("synthetic-unrelated", []);
    spawn(rawExecutable, rawArguments);
    spawn(rawExecutable, rawArguments);
    assert.deepEqual([unrelated, first, later].map(child => child.listenerCount("close")), [0, 1, 0]);
    unrelated.emit("close", 0, null);
    later.emit("close", 1, null);
    assert.deepEqual(await probe.wait(), { observed: false, status: "unobserved", category: "unavailable" });
    first.emit("close", 0, null);
    first.emit("close", 1, null);
    assert.deepEqual(await probe.wait(), { observed: true, status: "observed, wait=none", category: "zero" });
  });
});
