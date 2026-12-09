import assert from "node:assert/strict";
import childProcess, { type SpawnOptions, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { beforeEach, type MockTracker, type TestContext } from "node:test";
import { diagnosticCommand, diagnosticStderr, type MarkerObserver } from "./kb-recall-cache-timing.fixture.mts";
import { observeWindowsCacheParent } from "./kb-recall-cache-timing-parent.fixture.mts";
import type { RankingHint, rankingCache } from "./kb-recall-cache.mts";

export async function verifyWindowsCacheFrame(t: TestContext, directory: string,
  store: ReturnType<typeof rankingCache>, hint: RankingHint): Promise<void> {
  await store.write(hint, hint.createdAt);
  assert.ok(fs.existsSync(directory), "the helper creates a protected cache in the extended Windows path");
  const [file] = fs.readdirSync(directory);
  assert.match(file, /^[a-f0-9]{2}\.json$/);

  const launch = childProcess.spawnSync;
  let request: { command: string; args: string[]; options: SpawnSyncOptionsWithStringEncoding } | undefined;
  const spy = t.mock.method(childProcess, "spawnSync",
    (command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => {
      request = { command, args, options };
      const script = args.at(-1);
      assert.ok(script);
      const noAutoload = "$PSModuleAutoLoadingPreference='None'\n";
      return launch(command, [...args.slice(0, -1), noAutoload + script], options);
    });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(store.read(hint.createdAt), hint);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }

  assert.ok(request);
  const { command, args, options } = request;
  const frame = ["read", directory, file].join("\n");
  const encodedFrame = Buffer.from(frame);
  const replacement = Buffer.from("\uFFFD");
  const at = encodedFrame.indexOf(replacement);
  assert.notEqual(at, -1);
  const badUtf8 = Buffer.concat([encodedFrame.subarray(0, at), Buffer.from([0xff]), encodedFrame.subarray(at + replacement.length)]);
  assert.equal(badUtf8.toString("utf8"), frame, "a tolerant decoder would address the existing cache");
  const badRequests: [string, string | Buffer][] = [
    ["legacy JSON", JSON.stringify({ directory, file, create: false })],
    ["wrong mode", ["delete", directory, file].join("\n")],
    ["uppercase mode", ["READ", directory, file].join("\n")],
    ["nonliteral Unicode mode", ["re\u200Dad", directory, file].join("\n")],
    ["missing field", ["read", directory].join("\n")],
    ["additional field", frame + "\nextra"],
    ["trailing separator", frame + "\n"],
    ["carriage return", ["read\r", directory, file].join("\n")],
    ["embedded control", ["read", directory + "\t", file].join("\n")],
    ["invalid filename", ["read", directory, "..\\outside.json"].join("\n")],
    ["overlong path", ["read", directory + "x".repeat(3815), file].join("\n")],
    ["invalid UTF-8", badUtf8],
    ["UTF-8 BOM", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(frame)])],
  ];
  for (const [label, input] of badRequests) {
    const child = launch(command, args, { ...options, input });
    assert.equal(child.error, undefined, label);
    assert.equal(child.status, 1, label);
    assert.equal(child.stdout, "", label);
  }

  assert.equal(String(options.input), frame);
}

const clock = () => ({ mono: performance.now(), wall: Date.now() });
type ClockSample = ReturnType<typeof clock>;
const CLOCK_SKEW_MS = 50;
const plausible = (ms: number) => Number.isFinite(ms) && ms >= 0 && ms <= 60_000;
function bucket(ms: number): string {
  if (ms < 100) return "lt100ms";
  if (ms < 500) return "100-499ms";
  if (ms < 1000) return "500-999ms";
  if (ms < 2000) return "1000-1999ms";
  return ms < 3500 ? "2000-3499ms" : "3500ms-plus";
}

// The child sends a relative entry offset. Raw clock readings stay in this test process.
export function calibrateAclLaunch(start: ClockSample, streamed: boolean, sample = clock) {
  let entry: number | undefined, entryArrival: number | undefined, lastArrival: number | undefined;
  let lastChildMs: number | undefined, timedArrival: number | undefined, errorArrival: number | undefined;
  let exitArrival: number | undefined, forwarded = false, unstable = false;
  function relative(at: ClockSample): number | undefined {
    const mono = at.mono - start.mono, wall = at.wall - start.wall;
    return plausible(mono) && plausible(wall) && Math.abs(mono - wall) <= CLOCK_SKEW_MS ? mono : undefined;
  }
  function observe(): number | undefined {
    const at = relative(sample());
    if (at === undefined || (lastArrival !== undefined && at < lastArrival)) unstable = true;
    return at;
  }
  const marker: MarkerObserver = (kind, ms) => {
    const at = streamed ? observe() : undefined;
    lastArrival = at;
    if (kind === "entry") { entry = ms; entryArrival = at; }
    if (kind === "timed") { lastChildMs = ms; timedArrival = at; }
  };
  return {
    marker,
    exited() { exitArrival = observe(); },
    forwarded() {
      if (forwarded) return;
      forwarded = true;
      if (streamed) errorArrival = observe();
    },
    summary(end: ClockSample, closed: boolean): string {
      const stderr = forwarded ? "forwarded" : "clear";
      const unavailable = "timing-unavailable|stderr:" + stderr;
      const close = relative(end);
      if (!closed || unstable || entry === undefined || !plausible(entry) || close === undefined ||
        entry + (lastChildMs ?? 0) > close + CLOCK_SKEW_MS) return unavailable;
      const launch = "launch:" + bucket(entry);
      if (!streamed) return launch + "|first-delivery:unavailable|last-delivery:unavailable|last-to-close:unavailable|stderr:" + stderr;
      if (entryArrival === undefined || lastArrival === undefined || lastArrival > close ||
        (exitArrival !== undefined && exitArrival > close) ||
        (errorArrival !== undefined && errorArrival > close)) return unavailable;
      const firstLag = entryArrival - entry;
      const lastLag = timedArrival === undefined || lastChildMs === undefined ? undefined : timedArrival - entry - lastChildMs;
      if (firstLag < -CLOCK_SKEW_MS || (lastLag !== undefined && lastLag < -CLOCK_SKEW_MS)) return unavailable;
      return launch + "|first-delivery:" + bucket(Math.max(0, firstLag)) + "|last-delivery:" +
        (lastLag === undefined ? "unavailable" : bucket(Math.max(0, lastLag))) + "|last-to-close:" + bucket(close - lastArrival) +
        "|stderr:" + stderr + (errorArrival === undefined ? "" : "/" + bucket(errorArrival));
    },
  };
}

const FIRST_RANK_TEST = "rank slots are isolated by backend, query and installation and expire against the original completion time";
export function installWindowsCacheDiagnostic(tracker: MockTracker, reportLine: (line: string) => void,
  includeSuccess = false): () => Promise<void> {
  const nativeSpawn = childProcess.spawn;
  const nativeSpawnSync = childProcess.spawnSync;
  let writeObserved = false;
  let readObserved = false;
  let writeDone: Promise<void> | undefined;
  let parent: ReturnType<typeof observeWindowsCacheParent>;
  let reportIncomplete: (() => void) | undefined;
  function report(mode: string, started: ClockSample, trace: ReturnType<typeof diagnosticStderr>, outcome: string,
    calibration: ReturnType<typeof calibrateAclLaunch>, closed: boolean) {
    const end = clock();
    reportLine("Windows ACL " + mode + ": " + outcome + ", after " + Math.round(end.mono - started.mono) +
      "ms, phases=" + (trace.phases.join(",") || "none") + (trace.refusal ? ", refusal=" + trace.refusal : "") +
      (trace.timingCount ? ", timing=" + trace.timingCount + ":" + trace.timing.join("|") : "") +
      (trace.slotTest.length ? ", slot-test=" + trace.slotTest.join("|") : "") +
      ", binary-return-count=" + trace.binaryReturnCount + ", calibration=" + calibration.summary(end, closed));
  }

  const write = tracker.method(childProcess, "spawn", (bin: string, args: string[], options: SpawnOptions) => {
    if (writeObserved) return nativeSpawn(bin, args, options);
    const command = diagnosticCommand(bin, args);
    if (command.kind === "unrelated") return nativeSpawn(bin, args, options);
    writeObserved = true;
    if (command.kind === "instrumentation-unavailable") {
      reportLine("Windows ACL write: instrumentation-unavailable");
      return nativeSpawn(bin, args, options);
    }
    const started = clock();
    const child = nativeSpawn(bin, command.args(started.wall), options);
    const calibration = calibrateAclLaunch(started, true);
    const raw = child.stderr;
    if (!raw) return child;
    let other = false;
    const emit = raw.emit.bind(raw);
    const trace = diagnosticStderr(bytes => {
      other = true;
      calibration.forwarded();
      const deliver = () => emit("data", bytes);
      if (parent) parent.forwardStderr(deliver);
      else deliver();
    }, calibration.marker);
    raw.emit = (event: string | symbol, ...values: unknown[]) => {
      if (event === "data" && Buffer.isBuffer(values[0])) {
        trace.write(values[0]);
        return true;
      }
      if (event === "end" || event === "close") trace.end();
      return emit(event, ...values);
    };
    let reported = false;
    const diagnose = (outcome: string, closed = false) => {
      if (reported) return;
      reported = true;
      report("write", started, trace, outcome, calibration, closed);
    };
    reportIncomplete = () => diagnose("child-close-unobserved");
    child.once("error", () => diagnose("child-error"));
    child.once("exit", calibration.exited);
    writeDone = new Promise(resolve => child.once("close", (code, signal) => {
      trace.end();
      if (signal) diagnose("child-signalled", true);
      else if (code !== 0) diagnose("child-refused", true);
      else if (other || trace.phases.at(-1) !== "ready-to-reply") diagnose("unexpected-output", true);
      else if (includeSuccess) diagnose("child-completed", true);
      resolve();
    }));
    if (includeSuccess) parent = observeWindowsCacheParent(child, tracker);
    return child;
  });
  const read = tracker.method(childProcess, "spawnSync",
    (bin: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => {
      if (readObserved) return nativeSpawnSync(bin, args, options);
      const command = diagnosticCommand(bin, args);
      if (command.kind === "unrelated") return nativeSpawnSync(bin, args, options);
      readObserved = true;
      if (command.kind === "instrumentation-unavailable") {
        reportLine("Windows ACL read: instrumentation-unavailable");
        return nativeSpawnSync(bin, args, options);
      }
      const started = clock();
      const child = nativeSpawnSync(bin, command.args(started.wall), options);
      const calibration = calibrateAclLaunch(started, false);
      const unmarked: Buffer[] = [];
      const trace = diagnosticStderr(bytes => { calibration.forwarded(); unmarked.push(bytes); }, calibration.marker);
      if (typeof child.stderr === "string") trace.write(Buffer.from(child.stderr, "utf8"));
      trace.end();
      const stderr = typeof child.stderr === "string" ? Buffer.concat(unmarked).toString("utf8") : child.stderr;
      if (child.error && "code" in child.error && child.error.code === "ETIMEDOUT") report("read", started, trace, "deadline", calibration, true);
      else if (child.error || child.signal || child.status !== 0) report("read", started, trace, "child-refused", calibration, true);
      else if (stderr || child.stdout !== "ok" || trace.phases.at(-1) !== "ready-to-reply") report("read", started, trace, "unexpected-output", calibration, true);
      else if (includeSuccess) report("read", started, trace, "child-completed", calibration, true);
      return { ...child, stderr };
    });
  syncBuiltinESMExports();
  return async () => {
    let timer: NodeJS.Timeout | undefined;
    try {
      if (writeDone) await Promise.race([writeDone, new Promise<void>(resolve => {
        timer = setTimeout(() => {
          reportIncomplete?.();
          resolve();
        }, 1_000);
      })]);
    } finally {
      clearTimeout(timer);
      parent?.restore();
      write.mock.restore();
      read.mock.restore();
      syncBuiltinESMExports();
    }
    if (includeSuccess && writeObserved) reportLine("Windows ACL write parent-first: " + (parent?.reason() ?? "unavailable"));
    if (includeSuccess && !writeObserved) reportLine("Windows ACL write: child-not-started");
    if (includeSuccess && !readObserved) reportLine("Windows ACL read: child-not-started");
  };
}

beforeEach(t => {
  if (process.platform !== "win32" || t.name !== FIRST_RANK_TEST || !("mock" in t)) return;
  t.after(installWindowsCacheDiagnostic(t.mock, line => t.diagnostic(line)));
});
