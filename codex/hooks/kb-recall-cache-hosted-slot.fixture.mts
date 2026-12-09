import childProcess, { type SpawnOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

import { rankingCache, type RankingHint } from "./kb-recall-cache.mts";
import { installWindowsCacheDiagnostic } from "./kb-recall-cache-frame.fixture.mts";

const LEGACY = "    $slotPresent = (Test-Path -LiteralPath $file)";
const EXACT_NAME = [
  "    $slotEntries = [IO.Directory]::GetFileSystemEntries($leaf, $fields[2], [IO.SearchOption]::TopDirectoryOnly)",
  "    if ($null -eq $slotEntries -or $slotEntries.Length -gt 1 -or",
  "      ($slotEntries.Length -eq 1 -and -not [string]::Equals($slotEntries[0], $file, [StringComparison]::OrdinalIgnoreCase))) { throw 'unsafe cache path' }",
  "    $slotPresent = $slotEntries.Length -eq 1",
].join("\n");
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const HINT: RankingHint = { binding: "e".repeat(64), ids: ["37"], truncated: false, createdAt: 2_000_000 };

type Variant = "legacy" | "exact";
type Provision = (cleanup: (remove: () => void) => void) => string;
interface Sample {
  before: string;
  after: string;
  child: string;
  decision: string;
}

function observation(lines: string[]): Sample | undefined {
  const child = lines.find(line => line.startsWith("Windows ACL write: "));
  const outcome = /^Windows ACL write: (child-completed|child-refused|child-signalled),/.exec(child ?? "");
  const bracket = /, slot-test=before@([0-9]{1,5})(?:\|(present|absent)@([0-9]{1,5}))?,/.exec(child ?? "");
  const parent = lines.find(line => line.startsWith("Windows ACL write parent-first: "));
  const decision = /^Windows ACL write parent-first: (deadline|process-error|stdin-error|stderr|stdout-overlength|invalid-close|accepted-close|unavailable)$/
    .exec(parent ?? "");
  if (!outcome || !bracket || !decision) return;
  return { before: bracket[1], after: bracket[2] ? bracket[2] + "@" + bracket[3] : "unobserved",
    child: outcome[1], decision: decision[1] };
}

async function measure(t: TestContext, prepare: () => string, variant: Variant): Promise<Sample | undefined> {
  const root = prepare();
  const lines: string[] = [];
  let launches = 0;
  const nativeSpawn = childProcess.spawn;
  const intercept = t.mock.method(childProcess, "spawn", (bin: string, args: string[], options: SpawnOptions) => {
    const source = args[4];
    if (bin !== POWERSHELL || args.length !== 5 || args.slice(0, 4).join(" ") !== "-NoLogo -NoProfile -NonInteractive -Command"
      || source.split(EXACT_NAME).length !== 2 || !source.includes("if (-not $create -or $slotPresent)")) {
      throw new Error("slot comparison instrumentation unavailable");
    }
    if (++launches !== 1) throw new Error("slot comparison attempted a second write");
    const command = variant === "legacy" ? source.replace(EXACT_NAME, () => LEGACY) : source;
    return nativeSpawn(bin, [...args.slice(0, 4), command], options);
  });
  syncBuiltinESMExports();
  try {
    const restore = installWindowsCacheDiagnostic(t.mock, line => lines.push(line), true);
    try {
      await rankingCache(root, ["synthetic", "SYNTH", "model", "fixture", "ancestry"]).write(HINT, HINT.createdAt);
    } finally {
      await restore();
    }
  } finally {
    intercept.mock.restore();
    syncBuiltinESMExports();
  }
  return launches === 1 ? observation(lines) : undefined;
}

async function measureOrRedact(t: TestContext, prepare: () => string, variant: Variant) {
  try {
    return await measure(t, prepare, variant);
  } catch {
    t.diagnostic("Windows ACL slot comparison: " + variant + " redacted=unavailable");
    return undefined;
  }
}

export async function diagnoseWindowsSlotComparison(t: TestContext, provision: Provision): Promise<void> {
  const removals: Array<() => void> = [];
  // Try every owned removal before failing the test. A throwing after hook
  // can prevent later hooks from running.
  t.after(() => {
    let failed = false;
    for (const remove of removals) {
      try { remove(); } catch { failed = true; }
    }
    if (failed) throw new Error("Windows ACL slot comparison fixture cleanup failed");
  });
  const prepare = () => provision(remove => { removals.push(remove); });
  const legacy = await measureOrRedact(t, prepare, "legacy");
  const exact = await measureOrRedact(t, prepare, "exact");
  if (!legacy || !exact) {
    t.diagnostic("Windows ACL slot comparison: redacted=probe-stage-unconfirmed");
    return;
  }
  for (const [variant, value] of [["legacy", legacy], ["exact", exact]] as const) {
    t.diagnostic("Windows ACL slot comparison: " + variant + " before@" + value.before + " after=" + value.after
      + " child=" + value.child + " parent-first=" + value.decision);
  }
}
