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

test("the entry anchor is bounded, one-shot and consumed only before other markers", () => {
  const forwarded: Buffer[] = [];
  const seen: [string, number | undefined][] = [];
  const filter = diagnosticStderr(chunk => forwarded.push(chunk), (kind, ms) => seen.push([kind, ms]));
  const mark = prefix + "clock:3120\r\n";
  const duplicate = prefix + "clock:3120\n";
  const outside = prefix + "clock:60001\n";
  const raw = prefix + "clock:1700000000000\n";
  filter.write(Buffer.from(mark.slice(0, 9)));
  filter.write(Buffer.from(mark.slice(9) + duplicate + outside + raw));
  filter.write(Buffer.from(prefix + "entered\n" + timed("acl-retrieval", "base", "first", 1, 150)));
  filter.end();
  assert.deepEqual(seen, [["entry", 3120], ["phase", undefined], ["timed", 150]]);
  assert.equal(Buffer.concat(forwarded).toString(), duplicate + outside + raw);

  const late = diagnosticStderr(chunk => forwarded.push(chunk));
  late.write(Buffer.from(prefix + "entered\n" + mark));
  assert.equal(forwarded.at(-1)?.toString(), mark);
});

test("launch, marker lag, close gap and forwarded stderr use bounded relative buckets", async () => {
  const { calibrateAclLaunch } = await import("./kb-recall-cache-frame.fixture.mts");
  const start = { mono: 20, wall: 1_700_000_007_123 };
  let offset = 0;
  const sample = () => ({ mono: start.mono + offset, wall: start.wall + offset });
  const calibration = calibrateAclLaunch(start, true, sample);
  offset = 3300; calibration.marker("entry", 3100);
  offset = 3640; calibration.marker("timed", 150);
  offset = 3770; calibration.marker("phase");
  offset = 3820; calibration.forwarded();
  offset = 3990; calibration.exited();
  offset = 4000;
  assert.equal(calibration.summary(sample(), true), "launch:2000-3499ms|first-delivery:100-499ms|" +
    "last-delivery:100-499ms|last-to-close:100-499ms|stderr:forwarded/3500ms-plus");
  assert.equal(calibration.summary(sample(), false), "timing-unavailable|stderr:forwarded");
});

test("unavailable or implausible clock samples cannot yield a diagnosis", async () => {
  const { calibrateAclLaunch } = await import("./kb-recall-cache-frame.fixture.mts");
  const start = { mono: 30, wall: 1_700_000_007_123 };
  let sample = { mono: 230, wall: start.wall + 200 };
  const end = { mono: 430, wall: start.wall + 400 };
  const bad = calibrateAclLaunch(start, true, () => sample);
  bad.marker("entry", 3100);
  assert.equal(bad.summary(end, true), "timing-unavailable|stderr:clear");
  const unstable = calibrateAclLaunch(start, true, () => sample);
  unstable.marker("entry", 150);
  unstable.marker("timed", 10);
  assert.equal(unstable.summary({ ...end, wall: end.wall - 300 }, true), "timing-unavailable|stderr:clear");
  const unavailable = calibrateAclLaunch(start, true, () => sample);
  unavailable.marker("entry");
  assert.equal(unavailable.summary(end, true), "timing-unavailable|stderr:clear");
  const buffered = calibrateAclLaunch(start, false, () => sample);
  sample = end;
  buffered.marker("entry", 180);
  buffered.marker("timed", 20);
  buffered.forwarded();
  assert.equal(buffered.summary(end, true), "launch:100-499ms|first-delivery:unavailable|" +
    "last-delivery:unavailable|last-to-close:unavailable|stderr:forwarded");
});

test("cold fixture admission checks raw once and reports the separate trace result", async t => {
  const { attestWindowsCacheFixture: attest, verifyWindowsCacheFixtureComparison } =
    await import("./kb-recall-cache-directory.fixture.mts");
  const calls: string[] = [];
  const raw = (admitted: boolean) => async () => { calls.push("raw"); return admitted; };
  const trace = (admitted: boolean) => ({
    check: async () => { calls.push("trace"); return admitted; },
    report: (line: string) => calls.push(line),
  });

  await attest(raw(true));
  assert.deepEqual(calls.splice(0), ["raw"]);
  await attest(raw(true), trace(false));
  assert.deepEqual(calls.splice(0), ["raw", "trace", "Windows ACL cold fixture: raw=admitted, traced=refused"]);
  await assert.rejects(attest(raw(false), trace(true)), {
    message: "Windows cache fixture ancestry was refused by the native cache",
  });
  assert.deepEqual(calls.splice(0), ["raw", "trace", "Windows ACL cold fixture: raw=refused, traced=admitted"]);
  await assert.rejects(attest(raw(true), { ...trace(false), check: async () => undefined }), {
    message: "Windows cache fixture timing comparison was unavailable",
  });
  const brokenTrace = {
    ...trace(false),
    check: async () => { calls.push("trace"); throw new Error("synthetic trace failure"); },
  };
  assert.deepEqual(calls.splice(0), ["raw", "Windows ACL cold fixture: raw=admitted, traced=unavailable"]);
  await assert.rejects(attest(raw(false), brokenTrace), {
    message: "Windows cache fixture ancestry was refused by the native cache",
  });
  assert.deepEqual(calls.splice(0),
    ["raw", "trace", "Windows ACL cold fixture: raw=refused, traced=unavailable, reason=secondary-error"]);
  await assert.rejects(attest(raw(true), brokenTrace), {
    message: "Windows cache fixture timing comparison was unavailable",
  });
  assert.deepEqual(calls.splice(0),
    ["raw", "trace", "Windows ACL cold fixture: raw=admitted, traced=unavailable, reason=secondary-error"]);
  const primaryError = new Error("synthetic raw failure");
  await assert.rejects(attest(async () => { throw primaryError; }, brokenTrace), error => error === primaryError);
  assert.deepEqual(calls, ["Windows ACL cold fixture: raw=unavailable, traced=unavailable, reason=raw-error"]);

  if (process.platform === "win32") await verifyWindowsCacheFixtureComparison(t);
});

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
