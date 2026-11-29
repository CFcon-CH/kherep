import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { record } from "./model-policy.mts";
import { parseModelPolicyJson } from "./model-policy-user.mts";
import { assertRegular, CONFIG, PARITY, readManagedText } from "./start-model-artifacts.mts";
import { scanDocument, type Span } from "./toml-block-structure.mts";

const DEPTH = "max_depth";
const LEGACY_THREADS = "max_threads";
const THREADS = "max_concurrent_threads_per_session";
const MIN_DEPTH = 5n, MIN_THREADS = 8n;
const MAX_TOML_INTEGER = (1n << 63n) - 1n;
const INVALID_CONFIG = "advisor-capacity-unsupported-config";
const KEY = /"(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_-]+/g;
const KEY_PATH = new RegExp("^[ \\t]*((?:" + KEY.source + ")" + "(?:[ \\t]*\\.[ \\t]*(?:" + KEY.source + "))*)[ \\t]*(=)?");
const LIMITS = new Set<string>([DEPTH, LEGACY_THREADS, THREADS]);

type ConcurrencyKey = typeof LEGACY_THREADS | typeof THREADS;
type Count = number | string;
type Managed = { status: "managed"; maxDepth: Count; maxThreads: Count; concurrencyKey: ConcurrencyKey };
export type AdvisorCapacityReceipt = Managed | { status: "opted-out" };
type DriftReason = "target-unreadable" | "receipt-invalid" | "config-unsupported" | "limits-mismatch";
export type AdvisorCapacityCheck = AdvisorCapacityReceipt | { status: "unmanaged" } | { status: "drift"; reason: DriftReason };

interface Limit extends Span { value: bigint }
interface Limits {
  maxDepth?: Limit;
  maxThreads?: Limit;
  concurrencyKey: ConcurrencyKey;
  table?: Span;
  dotted: boolean;
}

function invalid(): never {
  throw new Error(INVALID_CONFIG);
}

function decodeKey(token: string): string {
  if (token.startsWith('"')) return JSON.parse(token) as string;
  return token.startsWith("'") ? token.slice(1, -1) : token;
}

function integer(raw: string): bigint {
  if (raw.length > 128 || !/^(?:[+-]?(?:0|[1-9](?:_?[0-9])*)|0x[0-9a-fA-F](?:_?[0-9a-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/.test(raw)) invalid();
  const value = BigInt(raw.replaceAll("_", ""));
  if (value < 0n || value > MAX_TOML_INTEGER) invalid();
  return value;
}

function nextLine(text: string, at: number): number {
  const newline = text.indexOf("\n", at);
  return newline < 0 ? text.length : newline + 1;
}

// Only these two TOML scopes can define the capacity knobs. Use the shared
// structure scanner to skip nested tables and multiline strings/collections.
// Replacing CR before LF with a space keeps scanner offsets aligned to source.
function configuredLimits(config: string): Limits {
  const text = config.replace(/\r(?=\n)/g, " ");
  const { tables, multiline } = scanDocument(text);
  const agents = tables.filter(({ path: names }) => names[0] === "agents" && names.length === 1);
  if (agents.length > 1 || agents[0]?.array || tables.some(({ path: names }) => names[0] === "agents" && LIMITS.has(names[1]))) invalid();
  const table = agents[0]?.span;
  const found = new Map<string, Limit>();
  let dotted = false;

  function scan(start: number, end: number, top: boolean): void {
    const spans = multiline.filter((span) => span.end > start && span.start < end).sort((a, b) => a.start - b.start);
    let span = 0;
    for (let offset = start; offset < end; offset = nextLine(text, offset)) {
      const line = text.slice(offset, Math.min(end, nextLine(text, offset))).trimEnd();
      const first = offset + line.length - line.trimStart().length;
      while (span < spans.length && spans[span].end <= first) span++;
      if (spans[span]?.start <= first) continue;
      const match = KEY_PATH.exec(line);
      if (!match) continue;
      const names = [...match[1].matchAll(KEY)].map(([token]) => decodeKey(token));
      if (top) {
        if (names[0] !== "agents") continue;
        if (table || names.length < 2 || !match[2]) invalid();
        dotted = true;
        names.shift();
      }
      const key = names[0];
      if (!LIMITS.has(key)) continue;
      if (names.length !== 1 || !match[2] || found.has(key)) invalid();
      const tail = line.slice(match[0].length);
      const raw = /^[ \t]*([^# \t]+)[ \t]*(?:#.*)?$/.exec(tail);
      if (!raw) invalid();
      const at = offset + match[0].length + tail.indexOf(raw[1]);
      found.set(key, { start: at, end: at + raw[1].length, value: integer(raw[1]) });
    }
  }

  scan(0, tables[0]?.span.start ?? text.length, true);
  if (table) scan(nextLine(text, table.start), table.end, false);
  if (found.has(THREADS) && found.has(LEGACY_THREADS)) invalid();
  const concurrencyKey = found.has(THREADS) ? THREADS : LEGACY_THREADS;
  return { maxDepth: found.get(DEPTH), maxThreads: found.get(concurrencyKey), concurrencyKey, dotted, table };
}

function count(value: bigint): Count {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

function managed(depth: bigint, threads: bigint, concurrencyKey: ConcurrencyKey): Managed {
  return { status: "managed", maxDepth: count(depth), maxThreads: count(threads), concurrencyKey };
}

export function planAdvisorCapacity(config: string, preserve = false): { config: string; receipt: AdvisorCapacityReceipt } {
  if (preserve) return { config, receipt: { status: "opted-out" } };
  let limits: Limits;
  try { limits = configuredLimits(config); } catch { return invalid(); }
  const newline = config.includes("\r\n") ? "\r\n" : "\n";
  const changes: (Span & { text: string })[] = [];
  const missing: string[] = [];
  function floor(limit: Limit | undefined, key: string, minimum: bigint): bigint {
    if (!limit) missing.push((limits.dotted ? "agents." : "") + key + " = " + minimum);
    else if (limit.value >= minimum) return limit.value;
    else changes.push({ ...limit, text: minimum.toString() });
    return minimum;
  }
  const depth = floor(limits.maxDepth, DEPTH, MIN_DEPTH);
  const threads = floor(limits.maxThreads, limits.concurrencyKey, MIN_THREADS);
  if (missing.length) {
    const at = limits.table ? nextLine(config, limits.table.start) : limits.dotted ? 0 : config.length;
    let prefix = at && config[at - 1] !== "\n" ? newline : "";
    if (!limits.table && !limits.dotted) prefix += (config.length ? newline : "") + "[agents]" + newline;
    changes.push({ start: at, end: at, text: prefix + missing.join(newline) + newline });
  }
  for (const change of changes.sort((a, b) => b.start - a.start)) {
    config = config.slice(0, change.start) + change.text + config.slice(change.end);
  }
  return { config, receipt: managed(depth, threads, limits.concurrencyKey) };
}

function drift(reason: DriftReason): AdvisorCapacityCheck {
  return { status: "drift", reason };
}

// Read two fixed files in the explicitly selected home using the same bounded
// managed-text reader as Codex start. Never include their contents in errors.
export function checkAdvisorCapacity(codexHome: string): AdvisorCapacityCheck {
  let config: string, receiptText: string;
  try {
    if (!path.isAbsolute(codexHome)) return drift("target-unreadable");
    assertRegular(codexHome, true);
    const home = fs.realpathSync.native(codexHome);
    const orchestra = path.join(home, "orchestra");
    assertRegular(orchestra, true);
    if (path.relative(orchestra, fs.realpathSync.native(orchestra))) return drift("target-unreadable");
    config = readManagedText(path.join(home, CONFIG));
    receiptText = readManagedText(path.join(home, PARITY));
  } catch {
    return drift("target-unreadable");
  }
  let receipt: unknown;
  try { receipt = parseModelPolicyJson(receiptText, { maxBytes: 1_048_576, maxDepth: 32 }); }
  catch { return drift("receipt-invalid"); }
  if (!record(receipt)) return drift("receipt-invalid");
  if (!Object.hasOwn(receipt, "advisorCapacity")) return { status: "unmanaged" };
  const expected = receipt.advisorCapacity;
  if (isDeepStrictEqual(expected, { status: "opted-out" })) return { status: "opted-out" };
  if (!record(expected) || expected.status !== "managed") return drift("receipt-invalid");
  let limits: Limits;
  try { limits = configuredLimits(config); } catch { return drift("config-unsupported"); }
  if (!limits.maxDepth || !limits.maxThreads || limits.maxDepth.value < MIN_DEPTH || limits.maxThreads.value < MIN_THREADS)
    return drift("limits-mismatch");
  const actual = managed(limits.maxDepth.value, limits.maxThreads.value, limits.concurrencyKey);
  return isDeepStrictEqual(actual, expected) ? actual : drift("limits-mismatch");
}
