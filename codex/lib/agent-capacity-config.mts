import { scanDocument, type Span } from "./toml-block-structure.mts";

const DEPTH = "max_depth";
export const LEGACY_THREADS = "max_threads";
export const THREADS = "max_concurrent_threads_per_session";
export const MIN_DEPTH = 5n, MIN_THREADS = 8n;
export const MAX_TOML_INTEGER = (1n << 63n) - 1n;
const INVALID_CONFIG = "advisor-capacity-unsupported-config: review conflicting limit keys or exact marker pairs, or use --preserve-agent-limits";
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
const MARKER_FORM = new RegExp("^[ \\t]*# (?:>>>|<<<) " + LABEL + " (?:depth|concurrency)(?: [<>]+)?[ \\t]*$");
const PARITY_INTRO = "# Managed Kherep Codex Maestro parity projection.";
interface Placement { start: string; end: string }

type ConcurrencyKey = typeof LEGACY_THREADS | typeof THREADS;
type Count = number | string;
export type Managed = { status: "managed"; maxDepth: Count; maxThreads: Count; concurrencyKey: ConcurrencyKey };
export type AdvisorCapacityReceipt = Managed | { status: "opted-out" };

interface Line extends Span { text: string }
interface Limit extends Span { value: bigint; line: Line; marked: boolean }
interface Limits {
  maxDepth?: Limit;
  maxThreads?: Limit;
  concurrencyKey: ConcurrencyKey;
  table?: Span;
  rootEnd: number;
  dotted: boolean;
  empty: Map<Region, Span>;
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

function bindRegion(config: string, marks: ReadonlyMap<string, Line>, name: Region, limit: Limit | undefined,
  inside: (line: Line) => boolean): Span | undefined {
  const [open, close] = MARKERS[name].map((mark) => marks.get(mark));
  if (!open && !close) return undefined;
  if (!open || !close || open.end > close.start || !inside(open) || !inside(close)) invalid();
  if (!limit) {
    if (!/^[ \t\r\n]*$/.test(config.slice(open.end, close.start))) invalid();
    return { start: open.end, end: close.start };
  }
  if (open.end !== limit.line.start || limit.line.end !== close.start) invalid();
  limit.marked = true;
  return undefined;
}

export const configuredLimits = (config: string): Limits => limitsIn(config.replace(/^\ufeff/u, ""));

// Only root dotted keys and a plain [agents] table can own the limit scalars.
// The structural scanner skips multiline text and keeps offsets through CRLF.
function limitsIn(config: string): Limits {
  const { tables, multiline } = scanDocument(config.replace(/\r(?=\n)/g, " "));
  const agents = tables.filter(({ path: names }) => names[0] === "agents" && names.length === 1);
  if (agents.length > 1 || agents[0]?.array || tables.some(({ path: names }) => names[0] === "agents" && LIMITS.has(names[1]))) invalid();
  const table = agents[0]?.span;
  const rootEnd = tables[0]?.span.start ?? config.length;
  const tableBody = table ? nextLine(config, table.start) : config.length;
  const found = new Map<string, Limit>();
  const marks = new Map<string, Line>();
  let dotted = false;
  for (const line of structuralLines(config, multiline)) {
    if (MARKER_LINES.has(line.text)) {
      if (marks.has(line.text)) invalid();
      marks.set(line.text, line);
      continue;
    }
    if (MARKER_FORM.test(line.text)) invalid();
    const top = line.start < rootEnd;
    if (!top && !(table && line.start >= tableBody && line.start < table.end)) continue;
    const match = KEY_PATH.exec(line.text.trimEnd());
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
    const tail = line.text.slice(match[0].length).trimEnd();
    const raw = /^[ \t]*([^# \t]+)[ \t]*(?:#.*)?$/.exec(tail);
    if (!raw) invalid();
    const start = line.start + match[0].length + tail.indexOf(raw[1]);
    found.set(key, { start, end: start + raw[1].length, value: integer(raw[1]), line, marked: false });
  }
  if (found.has(THREADS) && found.has(LEGACY_THREADS)) invalid();
  const concurrencyKey = found.has(THREADS) ? THREADS : LEGACY_THREADS;
  const maxDepth = found.get(DEPTH), maxThreads = found.get(concurrencyKey);
  const empty = new Map<Region, Span>();
  const inside = (line: Line) => table ? line.start >= tableBody && line.start < table.end : line.start < rootEnd;
  for (const [name, limit] of [[REGIONS[0], maxDepth], [REGIONS[1], maxThreads]] as const) {
    const span = bindRegion(config, marks, name, limit, inside);
    if (span) empty.set(name, span);
  }
  return { maxDepth, maxThreads, concurrencyKey, table, rootEnd, dotted: dotted || (!table && empty.size > 0), empty };
}

function count(value: bigint): Count {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

export function managed(depth: bigint, threads: bigint, concurrencyKey: ConcurrencyKey): Managed {
  return { status: "managed", maxDepth: count(depth), maxThreads: count(threads), concurrencyKey };
}

function region(name: Region, body: string, newline: string, finalNewline: string): string {
  const [open, close] = MARKERS[name];
  return open + newline + body + newline + close + finalNewline;
}

// Insert immediately before the known parity introduction and a real table
// boundary, so the new [agents] cannot take ownership of existing keys.
function preparedTableOffset(config: string, placement: Placement): number {
  const { tables, multiline } = scanDocument(config.replace(/\r(?=\n)/g, " "));
  const lines = [...structuralLines(config, multiline)];
  const first = lines.find(({ text }) => text === placement.start);
  const last = lines.find(({ text }) => text === placement.end);
  const intros = lines.filter(({ start, text }) => first && last && start >= first.end && start < last.start && text === PARITY_INTRO);
  if (intros.length !== 1 || !last) return invalid();
  const intro = intros[0];
  const following = tables.find(({ span }) => span.start >= intro.end && span.start < last.start);
  if (!following || !config.slice(intro.end, following.span.start).split(/\r?\n/).every(line => /^[ \t]*(?:#.*)?$/.test(line))) invalid();
  return intro.start;
}

// Re-anchor only a generated table with both exact regions and no operator keys.
export function advisorCapacityFragments(source: string, placement: Placement, known: string[]): string[] {
  const config = source.replace(/^\ufeff/u, "");
  try {
    const limits = limitsIn(config);
    const table = limits.table;
    if (!table || (!limits.maxDepth?.marked && !limits.empty.has("depth"))
      || (!limits.maxThreads?.marked && !limits.empty.has("concurrency"))) return [];
    const { multiline } = scanDocument(config.replace(/\r(?=\n)/g, " "));
    const lines = [...structuralLines(config, multiline)];
    const starts = lines.filter(({ text }) => text === placement.start);
    const ends = lines.filter(({ text }) => text === placement.end);
    const intros = lines.filter(({ text }) => text === PARITY_INTRO);
    if (starts.length !== 1 || ends.length !== 1 || intros.length !== 1) return [];
    const [start] = starts, [end] = ends, [intro] = intros;
    if (table.start < start.end || intro.start <= table.start || intro.start >= end.start || intro.end > table.end
      || !/^\[agents\]\r?\n$/.test(config.slice(table.start, nextLine(config, table.start)))
      || !/^[ \t\r\n]*$/.test(config.slice(start.end, table.start))) return [];
    const allowed = new Set([limits.maxDepth?.line.start, limits.maxThreads?.line.start]);
    const body = lines.filter(line => line.start > table.start && line.start < intro.start);
    const prefix = config.slice(table.start, intro.start);
    if (!/\r?\n[ \t]*\r?\n$/.test(prefix) || body.some(line => !allowed.has(line.start)
      && !MARKER_LINES.has(line.text) && !/^[ \t]*$/.test(line.text))) return [];
    return known.filter(fragment => fragment.trimStart().startsWith(PARITY_INTRO + "\n"))
      .map(fragment => prefix + fragment.trimStart());
  } catch { return []; }
}

export function planAdvisorCapacity(config: string, preserve = false, placement?: Placement): { config: string; receipt: AdvisorCapacityReceipt } {
  if (preserve) return { config, receipt: { status: "opted-out" } };
  const bom = config.startsWith("\ufeff") ? "\ufeff" : "";
  config = config.slice(bom.length);
  let limits: Limits;
  try { limits = limitsIn(config); } catch { return invalid(); }
  const newline = config.includes("\r\n") ? "\r\n" : "\n";
  const changes: (Span & { text: string })[] = [];
  const missing: string[] = [];
  function floor(name: Region, limit: Limit | undefined, key: string, minimum: bigint): bigint {
    if (!limit) {
      const body = (limits.dotted ? "agents." : "") + key + " = " + minimum;
      const empty = limits.empty.get(name);
      if (empty) changes.push({ ...empty, text: body + newline });
      else missing.push(region(name, body, newline, newline));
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
    const fresh = !limits.table && !limits.dotted;
    const at = limits.table ? nextLine(config, limits.table.start) : limits.dotted ? limits.rootEnd
      : placement ? preparedTableOffset(config, placement) : config.length;
    const prefix = at && config[at - 1] !== "\n" ? newline : "";
    const header = fresh ? (at && !placement ? newline : "") + "[agents]" + newline : "";
    changes.push({ start: at, end: at, text: prefix + header + missing.join("") + (fresh && placement ? newline : "") });
  }
  for (const change of changes.sort((a, b) => b.start - a.start || b.end - a.end)) {
    config = config.slice(0, change.start) + change.text + config.slice(change.end);
  }
  return { config: bom + config, receipt: managed(depth, threads, limits.concurrencyKey) };
}
