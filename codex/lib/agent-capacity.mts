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
const KEY_PATH = new RegExp("^[ \\t]*((?:" + KEY.source + ")(?:[ \\t]*\\.[ \\t]*(?:" + KEY.source + "))*)[ \\t]*(=)?");
const LIMITS = new Set<string>([DEPTH, LEGACY_THREADS, THREADS]);
const LABEL = "Kherep Codex Advisor Capacity";
const MARKERS = {
  depth: ["# >>> " + LABEL + " depth >>>", "# <<< " + LABEL + " depth <<<"],
  concurrency: ["# >>> " + LABEL + " concurrency >>>", "# <<< " + LABEL + " concurrency <<<"],
} as const;
type Region = keyof typeof MARKERS;
const REGIONS = ["depth", "concurrency"] as const;
const MARKER_LINES = new Set<string>(Object.values(MARKERS).flat());

type ConcurrencyKey = typeof LEGACY_THREADS | typeof THREADS;
type Count = number | string;
type Managed = { status: "managed"; maxDepth: Count; maxThreads: Count; concurrencyKey: ConcurrencyKey };
export type AdvisorCapacityReceipt = Managed | { status: "opted-out" };
type DriftReason = "target-unreadable" | "receipt-invalid" | "config-unsupported" | "limits-mismatch";
export type AdvisorCapacityCheck = AdvisorCapacityReceipt | { status: "unmanaged" } | { status: "drift"; reason: DriftReason };

interface Line extends Span { text: string }
interface Limit extends Span { value: bigint; line: Line; marked: boolean }
interface Limits {
  maxDepth?: Limit;
  maxThreads?: Limit;
  concurrencyKey: ConcurrencyKey;
  table?: Span;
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

function* structuralLines(config: string, spans: Span[]): Iterable<Line> {
  spans.sort((a, b) => a.start - b.start);
  let span = 0;
  for (let start = 0; start < config.length; ) {
    const end = nextLine(config, start);
    const text = config.slice(start, end).replace(/\r?\n$/, "");
    const first = start + text.length - text.trimStart().length;
    while (span < spans.length && spans[span].end <= first) span++;
    if (!(spans[span]?.start <= first)) yield { start, end, text };
    start = end;
  }
}

function bindRegion(marks: ReadonlyMap<string, Line>, name: Region, limit: Limit | undefined): void {
  const [open, close] = MARKERS[name].map((mark) => marks.get(mark));
  if (!open && !close) return;
  if (!open || !close || !limit || open.end !== limit.line.start || limit.line.end !== close.start) invalid();
  limit.marked = true;
}

// Only root dotted keys and a plain [agents] table can own the limit scalars.
// The structural scanner skips multiline text and keeps offsets through CRLF.
function configuredLimits(config: string): Limits {
  if (config.startsWith("\ufeff")) invalid();
  const { tables, multiline } = scanDocument(config.replace(/\r(?=\n)/g, " "));
  const agents = tables.filter(({ path: names }) => names[0] === "agents" && names.length === 1);
  if (agents.length > 1 || agents[0]?.array || tables.some(({ path: names }) => names[0] === "agents" && LIMITS.has(names[1]))) invalid();
  const table = agents[0]?.span;
  const topEnd = tables[0]?.span.start ?? config.length;
  const tableBody = table ? nextLine(config, table.start) : config.length;
  const found = new Map<string, Limit>();
  const marks = new Map<string, Line>();
  for (const line of structuralLines(config, multiline)) {
    if (/^\s*#\s*(?:[<>]+\s*)?Kherep Codex Advisor Capacity\b/.test(line.text)) {
      if (!MARKER_LINES.has(line.text) || marks.has(line.text)) invalid();
      marks.set(line.text, line);
      continue;
    }
    const top = line.start < topEnd;
    if (!top && !(table && line.start >= tableBody && line.start < table.end)) continue;
    const match = KEY_PATH.exec(line.text.trimEnd());
    if (!match) continue;
    const names = [...match[1].matchAll(KEY)].map(([token]) => decodeKey(token));
    if (top) {
      if (names[0] !== "agents") continue;
      if (table || names.length < 2 || !match[2]) invalid();
      names.shift();
    }
    const key = names[0];
    if (!LIMITS.has(key)) continue;
    if (names.length !== 1 || !match[2] || found.has(key)) invalid();
    const tail = line.text.slice(match[0].length).trimEnd();
    const raw = /^[ \t]*([^# \t]+)[ \t]*(?:#.*)?$/.exec(tail);
    if (!raw) invalid();
    const start = line.start + match[0].length + tail.indexOf(raw[1]);
    found.set(key, { start, end: start + raw[1].length, value: integer(raw[1]), line, marked: false });
  }
  if (found.has(THREADS) && found.has(LEGACY_THREADS)) invalid();
  const concurrencyKey = found.has(THREADS) ? THREADS : LEGACY_THREADS;
  const maxDepth = found.get(DEPTH), maxThreads = found.get(concurrencyKey);
  for (const [name, limit] of [[REGIONS[0], maxDepth], [REGIONS[1], maxThreads]] as const) bindRegion(marks, name, limit);
  return { maxDepth, maxThreads, concurrencyKey, table };
}

function count(value: bigint): Count {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

function managed(depth: bigint, threads: bigint, concurrencyKey: ConcurrencyKey): Managed {
  return { status: "managed", maxDepth: count(depth), maxThreads: count(threads), concurrencyKey };
}

function region(name: Region, body: string, newline: string, finalNewline: string): string {
  const [open, close] = MARKERS[name];
  return open + newline + body + newline + close + finalNewline;
}

export function planAdvisorCapacity(config: string, preserve = false): { config: string; receipt: AdvisorCapacityReceipt } {
  if (preserve) return { config, receipt: { status: "opted-out" } };
  let limits: Limits;
  try { limits = configuredLimits(config); } catch { return invalid(); }
  const newline = config.includes("\r\n") ? "\r\n" : "\n";
  const changes: (Span & { text: string })[] = [];
  const missing: string[] = [];
  function floor(name: Region, limit: Limit | undefined, key: string, minimum: bigint): bigint {
    if (!limit) {
      missing.push(region(name, (limits.table ? "" : "agents.") + key + " = " + minimum, newline, newline));
      return minimum;
    }
    const value = limit.value < minimum ? minimum : limit.value;
    const token = value === limit.value ? config.slice(limit.start, limit.end) : value.toString();
    if (!limit.marked) {
      const originalEol = config.slice(limit.line.start, limit.line.end).match(/\r?\n$/)?.[0] ?? "";
      const body = config.slice(limit.line.start, limit.start) + token
        + config.slice(limit.end, limit.line.end - originalEol.length);
      changes.push({ ...limit.line, text: region(name, body, originalEol || newline, originalEol) });
    } else if (value !== limit.value) {
      changes.push({ start: limit.start, end: limit.end, text: token });
    }
    return value;
  }
  const depth = floor("depth", limits.maxDepth, DEPTH, MIN_DEPTH);
  const threads = floor("concurrency", limits.maxThreads, limits.concurrencyKey, MIN_THREADS);
  if (missing.length) {
    const at = limits.table ? nextLine(config, limits.table.start) : 0;
    const prefix = at && config[at - 1] !== "\n" ? newline : "";
    changes.push({ start: at, end: at, text: prefix + missing.join("") });
  }
  for (const change of changes.sort((a, b) => b.start - a.start || b.end - a.end)) {
    config = config.slice(0, change.start) + change.text + config.slice(change.end);
  }
  return { config, receipt: managed(depth, threads, limits.concurrencyKey) };
}

function drift(reason: DriftReason): AdvisorCapacityCheck {
  return { status: "drift", reason };
}

function canonicalHome(home: string): string {
  if (!path.isAbsolute(home)) throw new Error("target-unreadable");
  const actual = fs.realpathSync.native(home);
  assertRegular(actual, true);
  const orchestra = path.join(actual, "orchestra");
  assertRegular(orchestra, true);
  if (path.relative(orchestra, fs.realpathSync.native(orchestra))) throw new Error("target-unreadable");
  return actual;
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
    if (!path.isAbsolute(codexHome)) throw new Error();
    if (!fs.lstatSync(path.join(codexHome, PARITY), { throwIfNoEntry: false })) return false;
    return parsedReceipt(readManagedText(path.join(canonicalHome(codexHome), PARITY))).status === "opted-out";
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
    receiptText = readManagedText(path.join(home, PARITY));
  } catch { return drift("target-unreadable"); }
  let recorded: AdvisorCapacityReceipt | { status: "unmanaged" };
  try { recorded = parsedReceipt(receiptText); }
  catch { return drift("receipt-invalid"); }
  if (exact && !isDeepStrictEqual(exact, recorded)) return drift("receipt-invalid");
  if (recorded.status !== "managed" && !exact) return recorded;
  let config: string;
  try { config = readManagedText(path.join(home, CONFIG)); }
  catch { return drift("target-unreadable"); }
  if (recorded.status !== "managed") return recorded;
  let limits: Limits;
  try { limits = configuredLimits(config); } catch { return drift("config-unsupported"); }
  if (!limits.maxDepth || !limits.maxThreads || limits.maxDepth.value < MIN_DEPTH || limits.maxThreads.value < MIN_THREADS)
    return drift("limits-mismatch");
  const actual = managed(limits.maxDepth.value, limits.maxThreads.value, limits.concurrencyKey);
  return exact && (!limits.maxDepth.marked || !limits.maxThreads.marked || !isDeepStrictEqual(actual, exact)) ? drift("limits-mismatch") : actual;
}
