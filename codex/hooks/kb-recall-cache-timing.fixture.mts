const TRACE_PREFIX = "kherep-acl-phase:";
const PARENT_WALL = "__KHEREP_TEST_PARENT_WALL_MS__";
const MAX_TIMED = 40;
const MAX_REGULAR_TIMED = MAX_TIMED - 2;
const MAX_TIMING_MS = 60_000;
const clockLine = new RegExp("^" + TRACE_PREFIX + "clock:(unavailable|0|[1-9][0-9]{0,4})\\r?\\n$");
const TIMING_WINDOW = 8;
const TRACE_STAGES = [
  ["$ErrorActionPreference = 'Stop'", "entered", true],
  ["$me = $identity.Value", "identity", true],
  ["$inputStream = [Console]::OpenStandardInput()", "frame-read", false],
  ["if ($length -eq $bytes.Length)", "frame-eof", false],
  ["$leaf = $fields[1]", "frame-valid", false],
  ["$parent = [IO.Path]::GetDirectoryName($leaf)", "path-valid", false],
  ["$acl = if ($directory) {", "first-acl-in", false],
  ["$kherepDiagBinary = $acl.GetSecurityDescriptorBinaryForm()", "first-acl-out", false],
  ["[Console]::Out.Write('ok')", "ready-to-reply", false],
] as const;
const TRACE_ROLES = ["setup", "base", "parent", "leaf", "slot"] as const;
const TRACE_DEPTHS = ["outside", "first", "ancestor"] as const;
const GUARD_REASONS = ["path", "owner", "ACL", "ACE", "access", "ancestor", "depth", "input", "target"] as const;

const BINARY = "$kherepDiagBinary = $acl.GetSecurityDescriptorBinaryForm()";
const DECODE = "$raw = [Security.AccessControl.RawSecurityDescriptor]::new($kherepDiagBinary, 0)";
const RAW_DESCRIPTOR = "$raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)";
const REPLY = "[Console]::Out.Write('ok')";
const RETRIEVAL = "$acl = if ($directory) {";
const RETRIEVAL_RETURN = "acl-retrieval-return";
const BINARY_RETURN = "descriptor-binary-return";
const DECODE_RETURN = "descriptor-decode-return";
const POLICY_ENTER = "descriptor-policy-enter";
const POLICY_RETURN = "descriptor-policy-return";
const LEAF_CHECK_RETURN = "leaf-check-return";
const SLOT_CHECK = "if (-not $create -or (Test-Path -LiteralPath $file))";
const SLOT_LINE = SLOT_CHECK + " { CheckPath $file $leaf }";
const slotLine = new RegExp("^" + TRACE_PREFIX + "slot-test:(before|present|absent)/(0|[1-9][0-9]{0,4})\\r?\\n$");
const LAST_DECODE_WITH_POLICY_PAIR = MAX_REGULAR_TIMED - 2;
const PAIRED_ANCESTOR_DEPTH = 5;
const RETRIEVAL_END = "    }\n    " + RAW_DESCRIPTOR;
const SITES: ReadonlyArray<{ anchor: string; site: string; role?: typeof TRACE_ROLES[number];
  timed?: boolean; firstOnly?: boolean }> = [
  { anchor: "$attributes = [int][IO.File]::GetAttributes($at)", site: "attributes" },
  { anchor: RETRIEVAL, site: "acl-retrieval", timed: true },
  { anchor: BINARY, site: "descriptor-binary", timed: true, firstOnly: true },
  { anchor: DECODE, site: "descriptor-decode", timed: true, firstOnly: true },
  { anchor: "$owners = $trusted", site: "descriptor-policy", timed: true, firstOnly: true },
  { anchor: "[void][IO.Directory]::CreateDirectory($parent)", site: "directory-create", role: "parent", timed: true },
  { anchor: "$rules = [Security.AccessControl.DirectorySecurity]::new()", site: "directory-policy", role: "leaf" },
  { anchor: "[void][IO.Directory]::CreateDirectory($leaf, $rules)", site: "directory-create", role: "leaf", timed: true },
  { anchor: SLOT_CHECK, site: "slot-exists", role: "slot" },
  { anchor: REPLY, site: "reply", role: "setup", timed: true },
];
const timedSites = [...new Set(SITES.filter(marker => marker.timed).map(marker => marker.site)),
  RETRIEVAL_RETURN, BINARY_RETURN, DECODE_RETURN, POLICY_ENTER, POLICY_RETURN, LEAF_CHECK_RETURN];
const timedLine = new RegExp("^" + TRACE_PREFIX + "timed:(" + timedSites.join("|") + ")/(" + TRACE_ROLES.join("|") +
  ")/(" + TRACE_DEPTHS.join("|") + ")/([1-9][0-9]?)/(0|[1-9][0-9]{0,4})\\r?\\n$");

const reasons = ["setup", ...SITES.map(marker => marker.site), ...GUARD_REASONS.map(reason => "guard-" + reason.toLowerCase())];
const refusals = reasons.flatMap(reason => TRACE_ROLES.flatMap(role => TRACE_DEPTHS.map(depth => [reason, role, depth].join("/"))));
const fields = [...TRACE_STAGES.map(stage => stage[1]), ...refusals.map(value => "refused:" + value)];
const known = new Map(fields.flatMap(label => ["\n", "\r\n"].map(end => [TRACE_PREFIX + label + end, label] as const)));

function timingSetup(): string {
  // Count only synthetic trace records. Keep them below the real read-side stderr buffer limit.
  return [
    "$kherepDiagBefore = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
    "$script:kherepDiagClock = [Diagnostics.Stopwatch]::StartNew()",
    "$kherepDiagSpan = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $kherepDiagBefore",
    "$kherepDiagEntryMs = $kherepDiagBefore - " + PARENT_WALL + "L",
    "$kherepDiagEntry = 'unavailable'",
    "if ($kherepDiagSpan -ge 0 -and $kherepDiagSpan -le 50 -and $kherepDiagEntryMs -ge 0 -and " +
    "$kherepDiagEntryMs -le " + MAX_TIMING_MS + ") { $kherepDiagEntry = $kherepDiagEntryMs }",
    "[Console]::Error.WriteLine('" + TRACE_PREFIX + "clock:' + $kherepDiagEntry); [Console]::Error.Flush()",
    "$script:kherepDiagOrdinal = 0",
    "function Write-KherepDiagTick($site) {",
    "$limit = if ($site -eq 'reply') { " + MAX_TIMED + " } elseif ($site -eq '" + LEAF_CHECK_RETURN + "') { " +
    (MAX_TIMED - 1) + " } else { " + MAX_REGULAR_TIMED + " }",
    "if ($script:kherepDiagOrdinal -ge $limit) { return }",
    "$script:kherepDiagOrdinal++",
    "$ms = [Math]::Min(" + MAX_TIMING_MS + "L, $script:kherepDiagClock.ElapsedMilliseconds)",
    "[Console]::Error.WriteLine('" + TRACE_PREFIX + "timed:' + $site + '/' + $script:kherepDiagRole + '/' +",
    "$script:kherepDiagDepth + '/' + $script:kherepDiagOrdinal + '/' + $ms); [Console]::Error.Flush()",
    "}",
  ].join("\n");
}

type DiagnosticCommand = { kind: "unrelated" } | { kind: "instrumentation-unavailable" } |
  { kind: "instrumented"; args: (parentWall: number) => string[] };

export function diagnosticCommand(bin: string, args: string[]): DiagnosticCommand {
  if (bin !== "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" ||
    !Array.isArray(args) || args.length !== 5 || args.slice(0, 4).join(" ") !== "-NoLogo -NoProfile -NonInteractive -Command") {
    return { kind: "unrelated" };
  }
  const source = args[4];
  if (!source.includes("function CheckPath($target, $leaf)") || !source.includes("throw 'unsafe cache target'") ||
    !source.includes("throw 'unsafe cache input'")) return { kind: "unrelated" };
  const unavailable = { kind: "instrumentation-unavailable" } as const;
  if (source.includes(PARENT_WALL) || source.split(RETRIEVAL_END).length !== 2 ||
    source.split(RAW_DESCRIPTOR).length !== 2 || source.split(SLOT_LINE).length !== 2) return unavailable;
  const returned = "    if ($script:kherepDiagRole -eq 'leaf' -and $script:kherepDiagDepth -eq 'ancestor') { " +
    "Write-KherepDiagTick '" + RETRIEVAL_RETURN + "' }";
  const binaryReturned = "    if ($script:kherepDiagRole -eq 'leaf' -and $script:kherepDiagDepth -eq 'ancestor') { " +
    "Write-KherepDiagTick '" + BINARY_RETURN + "' }";
  const fifthLeafWrite = "$create -and $script:kherepDiagRole -eq 'leaf' -and $script:kherepDiagDepth -eq 'ancestor' -and " +
    "$depth -eq " + PAIRED_ANCESTOR_DEPTH;
  const decodeReturned = "    if (" + fifthLeafWrite + ") { Write-KherepDiagTick '" + DECODE_RETURN + "' }";
  const lines = source.replace(RETRIEVAL_END,
    () => ["    }", returned, BINARY, binaryReturned, DECODE, decodeReturned].join("\n")).split("\n");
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
    if (stage === "entered") marker = timingSetup() + "\n" + marker +
      "; $script:kherepDiagFirstAcl = $true; $script:kherepDiagSite = 'setup'; " + roleDepth("setup");
    if (stage === "first-acl-in") marker = "if ($script:kherepDiagFirstAcl) { " + marker + " }";
    if (stage === "first-acl-out") marker = "if ($script:kherepDiagFirstAcl) { " + marker + "; $script:kherepDiagFirstAcl = $false }";
    if (!insert(anchor, marker, after)) return unavailable;
  }
  if (!insert("for ($depth = 0; $depth -lt 64; $depth++) {",
    "$script:kherepDiagDepth = if ($depth -eq 0) { 'first' } else { 'ancestor' }", true)) return unavailable;
  for (const { anchor, site, role, timed, firstOnly } of SITES) {
    const markSite = (role ? roleDepth(role) + "; " : "") + "$script:kherepDiagSite = '" + site + "'";
    const invocation = "Write-KherepDiagTick '" + site + "'";
    const tick = firstOnly ? "; if ($script:kherepDiagDepth -eq 'first') { " + invocation + " }" : timed ? "; " + invocation : "";
    if (!insert(anchor, markSite + tick)) return unavailable;
  }
  // Arm both policy marks together without consuming either reserved slot.
  const policyEnter = "$kherepDiagPolicyPair = " + fifthLeafWrite + " -and $script:kherepDiagOrdinal -le " +
    LAST_DECODE_WITH_POLICY_PAIR + "; if ($kherepDiagPolicyPair) { Write-KherepDiagTick '" + POLICY_ENTER + "' }";
  if (!insert("$owners = $trusted", policyEnter) || !insert("if ($isRoot) { return }",
    "if ($kherepDiagPolicyPair) { Write-KherepDiagTick '" + POLICY_RETURN + "' }")) return unavailable;
  if (!insert("CheckPath $leaf $leaf", roleDepth("leaf") + "; Write-KherepDiagTick '" + LEAF_CHECK_RETURN + "'", true)) return unavailable;
  // These two write-only observations have their own reservation, so neither can consume a timed slot.
  const slotMark = (stage: string) => "[Console]::Error.WriteLine('" + TRACE_PREFIX + "slot-test:' + " + stage +
    " + '/' + [Math]::Min(" + MAX_TIMING_MS + "L, $script:kherepDiagClock.ElapsedMilliseconds)); [Console]::Error.Flush()";
  let script = lines.join("\n").replace(SLOT_LINE, () => [
    "$kherepDiagSlotPresent = $false",
    "  if ($create) {",
    "    " + slotMark("'before'"),
    "    $kherepDiagSlotPresent = (Test-Path -LiteralPath $file)",
    "    $kherepDiagSlotState = if ($kherepDiagSlotPresent) { 'present' } else { 'absent' }",
    "    " + slotMark("$kherepDiagSlotState"),
    "  }",
    "  if (-not $create -or $kherepDiagSlotPresent) { CheckPath $file $leaf }",
  ].join("\n"));
  for (const [target, role] of [["baseDir", "base"], ["parent", "parent"], ["leaf", "leaf"], ["file", "slot"]]) {
    const invocation = "CheckPath $" + target + " $leaf";
    if (script.split(invocation).length !== 2) return unavailable;
    script = script.replace(invocation, () => roleDepth(role) + "; " + invocation);
  }
  const tail = "} catch { exit 1 }";
  if (script.split(tail).length !== 2) return unavailable;
  // Only exact messages from the existing explicit guards can name a guard. Native failures use the last fixed site.
  const guards = GUARD_REASONS.map(reason => "'unsafe cache " + reason + "' { 'guard-" + reason.toLowerCase() + "' }").join("; ");
  const refusal = "$kind = switch -CaseSensitive -Exact ($_.Exception.Message) { " + guards +
    "; default { $script:kherepDiagSite } }; [Console]::Error.WriteLine('" + TRACE_PREFIX +
    "refused:' + $kind + '/' + $script:kherepDiagRole + '/' + $script:kherepDiagDepth); [Console]::Error.Flush()";
  const instrumented = script.replace(tail, () => "} catch { " + refusal + "; exit 1 }");
  return { kind: "instrumented", args: parentWall => [...args.slice(0, -1),
    instrumented.replace(PARENT_WALL, () => String(Number.isSafeInteger(parentWall) && parentWall >= 0 ? parentWall : -1))] };
}

export type MarkerObserver = (kind: "entry" | "timed" | "phase", ms?: number) => void;

export function diagnosticStderr(forward: (data: Buffer) => void, observe?: MarkerObserver) {
  const phases: string[] = [];
  const timing: string[] = [];
  const slotTest: string[] = [];
  let timingCount = 0;
  let binaryReturnCount = 0;
  let leafCheckReturned = false;
  let entrySeen = false;
  let lastMs = 0;
  let refusal: string | undefined;
  let pending = "";
  let atLineStart = true;
  const pass = (text: string) => forward(Buffer.from(text, "latin1"));
  function takeClock(line: string): boolean {
    const match = clockLine.exec(line);
    if (!match || entrySeen || phases.length || timingCount) return false;
    const ms = match[1] === "unavailable" ? undefined : Number(match[1]);
    if (ms !== undefined && ms > MAX_TIMING_MS) return false;
    entrySeen = true;
    observe?.("entry", ms);
    return true;
  }
  function takeSlotTest(line: string): boolean {
    const match = slotLine.exec(line);
    if (!match || !leafCheckReturned || refusal || phases.includes("ready-to-reply")) return false;
    const [, stage, milliseconds] = match;
    const ms = Number(milliseconds);
    if (slotTest.length !== (stage === "before" ? 0 : 1) || ms < lastMs || ms > MAX_TIMING_MS) return false;
    slotTest.push(stage + "@" + milliseconds);
    lastMs = ms;
    observe?.("timed", ms);
    return true;
  }
  function takeTiming(line: string): boolean {
    const match = timedLine.exec(line);
    if (!match) return false;
    const [, site, role, depth, ordinal, milliseconds] = match;
    const ms = Number(milliseconds);
    const limit = site === "reply" ? MAX_TIMED : site === LEAF_CHECK_RETURN ? MAX_TIMED - 1 : MAX_REGULAR_TIMED;
    if (timingCount >= limit || Number(ordinal) !== timingCount + 1 || ms < lastMs || ms > MAX_TIMING_MS) return false;
    if (site === LEAF_CHECK_RETURN) {
      if (leafCheckReturned || role !== "leaf" || depth !== "outside") return false;
      leafCheckReturned = true;
    }
    if (site === RETRIEVAL_RETURN && (role !== "leaf" || depth !== "ancestor" ||
      !timing.at(-1)?.startsWith(timingCount + ":acl-retrieval/leaf/ancestor@"))) return false;
    if (site === BINARY_RETURN && (role !== "leaf" || depth !== "ancestor" ||
      !timing.at(-1)?.startsWith(timingCount + ":acl-retrieval-return/leaf/ancestor@"))) return false;
    if (site === DECODE_RETURN && (binaryReturnCount !== PAIRED_ANCESTOR_DEPTH ||
      role !== "leaf" || depth !== "ancestor" ||
      !timing.at(-1)?.startsWith(timingCount + ":descriptor-binary-return/leaf/ancestor@"))) return false;
    if (site === POLICY_ENTER || site === POLICY_RETURN) {
      const entering = site === POLICY_ENTER;
      const previous = entering ? DECODE_RETURN : POLICY_ENTER;
      const previousLimit = entering ? LAST_DECODE_WITH_POLICY_PAIR : MAX_REGULAR_TIMED - 1;
      if (role !== "leaf" || depth !== "ancestor" || binaryReturnCount !== PAIRED_ANCESTOR_DEPTH ||
        timingCount > previousLimit ||
        !timing.at(-1)?.startsWith(timingCount + ":" + previous + "/leaf/ancestor@")) return false;
    }
    if (site === BINARY_RETURN) binaryReturnCount++;
    timingCount++;
    lastMs = ms;
    timing.push(ordinal + ":" + site + "/" + role + "/" + depth + "@" + milliseconds);
    if (timing.length > TIMING_WINDOW) timing.shift();
    observe?.("timed", ms);
    return true;
  }
  return {
    phases,
    timing,
    slotTest,
    get refusal() { return refusal; },
    get timingCount() { return timingCount; },
    get binaryReturnCount() { return binaryReturnCount; },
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
          const label = phases.length <= TRACE_STAGES.length ? known.get(candidate) : undefined;
          if (label?.startsWith("refused:") && refusal === undefined) {
            refusal = label.slice("refused:".length);
            phases.push("refused");
            observe?.("phase");
          } else if (label && !label.startsWith("refused:") && !phases.includes(label)) {
            phases.push(label);
            observe?.("phase");
          } else if (newline < 0 && candidate.length <= 80 &&
            (TRACE_PREFIX.startsWith(candidate) || candidate.startsWith(TRACE_PREFIX))) {
            pending = candidate;
            return;
          } else if (!takeClock(candidate) && !takeTiming(candidate) && !takeSlotTest(candidate)) pass(candidate);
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
