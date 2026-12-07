import assert from "node:assert/strict";
import childProcess, { type SpawnOptions, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { beforeEach, type MockTracker, type TestContext } from "node:test";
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

const FIRST_RANK_TEST = "rank slots are isolated by backend, query and installation and expire against the original completion time";
const TRACE_PREFIX = "kherep-acl-phase:";
const TRACE_STAGES = [
  ["$ErrorActionPreference = 'Stop'", "entered", true],
  ["$me = $identity.Value", "identity", true],
  ["$inputStream = [Console]::OpenStandardInput()", "frame-read", false],
  ["if ($length -eq $bytes.Length)", "frame-eof", false],
  ["$leaf = $fields[1]", "frame-valid", false],
  ["$parent = [IO.Path]::GetDirectoryName($leaf)", "path-valid", false],
  ["$acl = if ($directory) {", "first-acl-in", false],
  ["$raw = [Security.AccessControl.RawSecurityDescriptor]::new", "first-acl-out", false],
  ["[Console]::Out.Write('ok')", "ready-to-reply", false],
] as const;

const TRACE_ROLES = ["setup", "base", "parent", "leaf", "slot"] as const;
const TRACE_DEPTHS = ["outside", "first", "ancestor"] as const;
const GUARD_REASONS = ["path", "owner", "ACL", "ACE", "access", "ancestor", "depth", "input", "target"] as const;
const SITE_MARKERS = [
  ["$attributes = [int][IO.File]::GetAttributes($at)", "attributes"],
  ["$acl = if ($directory) {", "acl-retrieval"],
  ["$raw = [Security.AccessControl.RawSecurityDescriptor]::new", "descriptor-decode"],
  ["$owners = $trusted", "descriptor-policy"],
  ["[void][IO.Directory]::CreateDirectory($parent)", "directory-create", "parent"],
  ["$rules = [Security.AccessControl.DirectorySecurity]::new()", "directory-policy", "leaf"],
  ["[void][IO.Directory]::CreateDirectory($leaf, $rules)", "directory-create", "leaf"],
  ["if (-not $create -or (Test-Path -LiteralPath $file))", "slot-exists", "slot"],
] as const;

function diagnosticCommand(bin: string, args: string[]): string[] | undefined {
  if (bin !== "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" ||
    !Array.isArray(args) || args.length !== 5 || args.slice(0, 4).join(" ") !== "-NoLogo -NoProfile -NonInteractive -Command") return;
  const lines = args[4].split("\n");
  const fixed = (stage: string) => "[Console]::Error.WriteLine('" + TRACE_PREFIX + stage + "'); [Console]::Error.Flush()";
  const roleDepth = (role: string) => "$script:kherepDiagRole = '" + role + "'; $script:kherepDiagDepth = 'outside'";
  function insert(anchor: string, marker: string, after = false): boolean {
    const indexes = lines.flatMap((line, index) => line.trimStart().startsWith(anchor) ? [index] : []);
    if (indexes.length !== 1) return false;
    lines.splice(indexes[0] + Number(after), 0, marker);
    return true;
  }
  for (const [anchor, stage, after] of TRACE_STAGES) {
    let marker = fixed(stage);
    if (stage === "entered") marker += "; $script:kherepDiagFirstAcl = $true; $script:kherepDiagSite = 'setup'; " + roleDepth("setup");
    if (stage === "first-acl-in") marker = "if ($script:kherepDiagFirstAcl) { " + marker + " }";
    if (stage === "first-acl-out") marker = "if ($script:kherepDiagFirstAcl) { " + marker + "; $script:kherepDiagFirstAcl = $false }";
    if (!insert(anchor, marker, after)) return;
  }
  if (!insert("for ($depth = 0; $depth -lt 64; $depth++) {",
    "$script:kherepDiagDepth = if ($depth -eq 0) { 'first' } else { 'ancestor' }", true)) return;
  for (const [anchor, stage, role] of SITE_MARKERS) {
    if (!insert(anchor, (role ? roleDepth(role) + "; " : "") + "$script:kherepDiagSite = '" + stage + "'")) return;
  }
  let script = lines.join("\n");
  for (const [target, role] of [["baseDir", "base"], ["parent", "parent"], ["leaf", "leaf"], ["file", "slot"]]) {
    const invocation = "CheckPath $" + target + " $leaf";
    if (script.split(invocation).length !== 2) return;
    script = script.replace(invocation, () => roleDepth(role) + "; " + invocation);
  }
  const tail = "} catch { exit 1 }";
  if (script.split(tail).length !== 2) return;
  // Only exact messages from the existing explicit guards can name a guard. Native failures use the last fixed site.
  const guards = GUARD_REASONS.map(reason => "'unsafe cache " + reason + "' { 'guard-" + reason.toLowerCase() + "' }").join("; ");
  const refusal = "$kind = switch -CaseSensitive -Exact ($_.Exception.Message) { " + guards +
    "; default { $script:kherepDiagSite } }; [Console]::Error.WriteLine('" + TRACE_PREFIX +
    "refused:' + $kind + '/' + $script:kherepDiagRole + '/' + $script:kherepDiagDepth); [Console]::Error.Flush()";
  return [...args.slice(0, -1), script.replace(tail, () => "} catch { " + refusal + "; exit 1 }")];
}

function diagnosticStderr(forward: (data: Buffer) => void) {
  const labels = [...TRACE_STAGES.map(stage => stage[1]), "refused"];
  const reasons = ["setup", ...SITE_MARKERS.map(item => item[1]), ...GUARD_REASONS.map(reason => "guard-" + reason.toLowerCase())];
  const refusals = reasons.flatMap(reason => TRACE_ROLES.flatMap(role => TRACE_DEPTHS.map(depth => [reason, role, depth].join("/"))));
  const fields = [...TRACE_STAGES.map(stage => stage[1]), ...refusals.map(value => "refused:" + value)];
  const known = fields.flatMap(label => ["\n", "\r\n"].map(end => [TRACE_PREFIX + label + end, label] as const));
  const phases: string[] = [];
  let refusal: string | undefined;
  let pending = "";
  let atLineStart = true;
  const pass = (text: string) => forward(Buffer.from(text, "latin1"));
  return {
    phases,
    get refusal() { return refusal; },
    write(input: Buffer) {
      const bytes = input.toString("latin1");
      for (let offset = 0; offset < bytes.length;) {
        const newline = bytes.indexOf("\n", offset);
        const next = newline < 0 ? bytes.length : newline + 1;
        const fragment = bytes.slice(offset, next);
        if (!atLineStart) {
          pass(fragment);
        } else {
          const candidate = pending + fragment;
          pending = "";
          const record = phases.length < labels.length ? known.find(item => item[0] === candidate) : undefined;
          if (record && record[1].startsWith("refused:") && refusal === undefined) {
            refusal = record[1].slice("refused:".length);
            phases.push("refused");
          } else if (record && !record[1].startsWith("refused:")) phases.push(record[1]);
          else if (newline < 0 && phases.length < labels.length && known.some(item => item[0].startsWith(candidate))) {
            pending = candidate;
            return;
          } else pass(candidate);
        }
        atLineStart = newline >= 0;
        offset = next;
      }
    },
    end() {
      if (pending) pass(pending);
      pending = "";
    },
  };
}

export function installWindowsCacheDiagnostic(tracker: MockTracker, reportLine: (line: string) => void,
  includeSuccess = false): () => Promise<void> {
  const nativeSpawn = childProcess.spawn;
  const nativeSpawnSync = childProcess.spawnSync;
  let writeObserved = false;
  let readObserved = false;
  let writeDone: Promise<void> | undefined;
  let reportIncomplete: (() => void) | undefined;
  function report(mode: string, started: number, trace: ReturnType<typeof diagnosticStderr>, outcome: string) {
    reportLine("Windows ACL " + mode + ": " + outcome + ", after " + Math.round(performance.now() - started) +
      "ms, phases=" + (trace.phases.join(",") || "none") + (trace.refusal ? ", refusal=" + trace.refusal : ""));
  }

  const write = tracker.method(childProcess, "spawn", (bin: string, args: string[], options: SpawnOptions) => {
    const command = writeObserved ? undefined : diagnosticCommand(bin, args);
    if (!command) return nativeSpawn(bin, args, options);
    writeObserved = true;
    const started = performance.now();
    const child = nativeSpawn(bin, command, options);
    const raw = child.stderr;
    if (!raw) return child;
    let other = false;
    const emit = raw.emit.bind(raw);
    const trace = diagnosticStderr(bytes => {
      other = true;
      emit("data", bytes);
    });
    raw.emit = (event: string | symbol, ...values: unknown[]) => {
      if (event === "data" && Buffer.isBuffer(values[0])) {
        trace.write(values[0]);
        return true;
      }
      if (event === "end" || event === "close") trace.end();
      return emit(event, ...values);
    };
    let reported = false;
    const diagnose = (outcome: string) => {
      if (reported) return;
      reported = true;
      report("write", started, trace, outcome);
    };
    reportIncomplete = () => diagnose("child-close-unobserved");
    child.once("error", () => diagnose("child-error"));
    writeDone = new Promise(resolve => child.once("close", (code, signal) => {
      if (signal) diagnose("child-signalled");
      else if (code !== 0) diagnose("child-refused");
      else if (other || trace.phases.at(-1) !== "ready-to-reply") diagnose("unexpected-output");
      else if (includeSuccess) diagnose("child-completed");
      resolve();
    }));
    return child;
  });
  const read = tracker.method(childProcess, "spawnSync",
    (bin: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => {
      const command = readObserved ? undefined : diagnosticCommand(bin, args);
      if (!command) return nativeSpawnSync(bin, args, options);
      readObserved = true;
      const started = performance.now();
      const child = nativeSpawnSync(bin, command, options);
      const unmarked: Buffer[] = [];
      const trace = diagnosticStderr(bytes => unmarked.push(bytes));
      if (typeof child.stderr === "string") trace.write(Buffer.from(child.stderr, "utf8"));
      trace.end();
      const stderr = typeof child.stderr === "string" ? Buffer.concat(unmarked).toString("utf8") : child.stderr;
      if (child.error && "code" in child.error && child.error.code === "ETIMEDOUT") report("read", started, trace, "deadline");
      else if (child.error || child.signal || child.status !== 0) report("read", started, trace, "child-refused");
      else if (stderr || child.stdout !== "ok" || trace.phases.at(-1) !== "ready-to-reply") report("read", started, trace, "unexpected-output");
      else if (includeSuccess) report("read", started, trace, "child-completed");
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
      write.mock.restore();
      read.mock.restore();
      syncBuiltinESMExports();
    }
    if (includeSuccess && !writeObserved) reportLine("Windows ACL write: child-not-started");
    if (includeSuccess && !readObserved) reportLine("Windows ACL read: child-not-started");
  };
}

beforeEach(t => {
  if (process.platform !== "win32" || t.name !== FIRST_RANK_TEST || !("mock" in t)) return;
  t.after(installWindowsCacheDiagnostic(t.mock, line => t.diagnostic(line)));
});
