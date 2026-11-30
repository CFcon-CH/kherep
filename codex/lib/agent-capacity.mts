import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { record } from "./model-policy.mts";
import { parseModelPolicyJson } from "./model-policy-user.mts";
import { CONFIG, PARITY, readManagedText } from "./start-model-artifacts.mts";
import { configuredLimits, LEGACY_THREADS, managed, MAX_TOML_INTEGER, MIN_DEPTH, MIN_THREADS, THREADS,
  type AdvisorCapacityReceipt, type Managed } from "./agent-capacity-config.mts";
export { planAdvisorCapacity, type AdvisorCapacityReceipt } from "./agent-capacity-config.mts";

type DriftReason = "target-unreadable" | "receipt-invalid" | "config-unsupported" | "limits-mismatch";
export type AdvisorCapacityCheck = AdvisorCapacityReceipt | { status: "unmanaged" } | { status: "drift"; reason: DriftReason };

function drift(reason: DriftReason): AdvisorCapacityCheck {
  return { status: "drift", reason };
}

function canonicalHome(home: string): string;
function canonicalHome(home: string, optional: true): string | undefined;
function canonicalHome(home: string, optional = false): string | undefined {
  if (!path.isAbsolute(home)) throw new Error("target-unreadable");
  try { return fs.realpathSync.native(home); }
  catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function validCount(value: unknown, minimum: bigint): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value) && BigInt(value) >= minimum;
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value)
    && BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER) && BigInt(value) <= MAX_TOML_INTEGER;
}

function parsedReceipt(text: string): AdvisorCapacityReceipt | { status: "unmanaged" } {
  const data = parseModelPolicyJson(text, { maxBytes: 1_048_576, maxDepth: 32 });
  if (!record(data) || data.schemaVersion !== 1) throw new Error("receipt-invalid");
  if (!Object.hasOwn(data, "advisorCapacity")) return { status: "unmanaged" };
  const capacity = data.advisorCapacity;
  if (isDeepStrictEqual(capacity, { status: "opted-out" })) return { status: "opted-out" };
  if (!record(capacity) || capacity.status !== "managed" || Object.keys(capacity).length !== 4
    || (capacity.concurrencyKey !== THREADS && capacity.concurrencyKey !== LEGACY_THREADS)
    || !validCount(capacity.maxDepth, MIN_DEPTH) || !validCount(capacity.maxThreads, MIN_THREADS)) {
    throw new Error("receipt-invalid");
  }
  return capacity as Managed;
}

export function advisorCapacityOptedOut(codexHome: string): boolean {
  try {
    const home = canonicalHome(codexHome, true);
    if (home === undefined) return false;
    const receipt = readManagedText(home, PARITY, true);
    return receipt !== undefined && parsedReceipt(receipt).status === "opted-out";
  } catch {
    throw new Error("advisor-capacity-intent-unavailable: select --preserve-agent-limits or --manage-agent-limits");
  }
}

// Explicit full-install readback binds both the stored receipt and the exact
// written limits, while the operator's later drift check accepts any valid floor.
export function checkAdvisorCapacity(codexHome: string, exact?: AdvisorCapacityReceipt): AdvisorCapacityCheck {
  let home: string, receiptText: string;
  try {
    home = canonicalHome(codexHome);
    receiptText = readManagedText(home, PARITY);
  } catch { return drift("target-unreadable"); }
  let recorded: AdvisorCapacityReceipt | { status: "unmanaged" };
  try { recorded = parsedReceipt(receiptText); }
  catch { return drift("receipt-invalid"); }
  if (exact && !isDeepStrictEqual(exact, recorded)) return drift("receipt-invalid");
  if (recorded.status !== "managed" && !exact) return recorded;
  let config: string;
  try { config = readManagedText(home, CONFIG); }
  catch { return drift("target-unreadable"); }
  if (recorded.status !== "managed") return recorded;
  let limits: ReturnType<typeof configuredLimits>;
  try { limits = configuredLimits(config); } catch { return drift("config-unsupported"); }
  if (!limits.maxDepth || !limits.maxThreads || limits.maxDepth.value < MIN_DEPTH || limits.maxThreads.value < MIN_THREADS)
    return drift("limits-mismatch");
  const actual = managed(limits.maxDepth.value, limits.maxThreads.value, limits.concurrencyKey);
  return exact && (!limits.maxDepth.marked || !limits.maxThreads.marked || !isDeepStrictEqual(actual, exact)) ? drift("limits-mismatch") : actual;
}
