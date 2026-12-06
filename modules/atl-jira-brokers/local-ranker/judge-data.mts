// Source checkout only (issue #1028): the data side of the local judge. The
// frozen #1020 files are read through a map of key paths that the lead writes
// from fixture-shape output, so neither the builder nor the lead reads them.
//
// Map paths: "<file alias>:<path>", segments split by ".", "[]" marks an
// array, "{id}" is replaced by the query id. Example:
//   { "queries": "fixture:queries[]", "id": "id", "text": "query", "research": "research",
//     "pool": "pools:{id}[]", "pool_id": "id", "pool_title": "title", "pool_excerpt": "excerpt",
//     "twg": "baseline:{id}.twg[]", "twg_id": "id" }
// "twg" entries may be page ids (strings) or objects read with twg_id, twg_title, twg_excerpt.

export interface JudgeMap {
  queries: string; id: string; text: string; research: string;
  pool: string; pool_id: string; pool_title: string; pool_excerpt?: string;
  twg: string; twg_id?: string; twg_title?: string; twg_excerpt?: string;
}

export interface Candidate { id: string; title: string; excerpt: string }
export interface JudgeQuery { id: string; text: string; research: boolean; pool: Candidate[]; twg: Candidate[] }

export class MapError extends Error { override name = "MapError"; }

const REQUIRED_PATHS = ["queries", "id", "text", "research", "pool", "pool_id", "pool_title", "twg"];
const OPTIONAL_PATHS = ["pool_excerpt", "twg_id", "twg_title", "twg_excerpt"];
const FILE_PATHS = ["queries", "pool", "twg"];

function validPath(path: string): boolean {
  return path.split(".").every((part) => {
    if (part === "[]") return true;
    const key = part.endsWith("[]") ? part.slice(0, -2) : part;
    return key.length > 0 && key === key.trim() && !/[\[\]{}:]/.test(key.replaceAll("{id}", ""));
  });
}

function readMap(value: unknown): JudgeMap {
  if (!value || typeof value !== "object" || Array.isArray(value) || REQUIRED_PATHS.some((key) => !Object.hasOwn(value, key))) {
    throw new MapError("judge map is missing a required path");
  }
  for (const [key, spec] of Object.entries(value)) {
    if (typeof spec !== "string" || (!REQUIRED_PATHS.includes(key) && !OPTIONAL_PATHS.includes(key))) {
      throw new MapError("invalid judge map field");
    }
    const alias = FILE_PATHS.includes(key) ? /^[a-z]+:/.exec(spec)?.[0] : undefined;
    if ((FILE_PATHS.includes(key) && !alias) || !validPath(alias ? spec.slice(alias.length) : spec)) {
      throw new MapError("invalid judge map path");
    }
  }
  return value as JudgeMap;
}

function walk(root: unknown, path: string, id = ""): unknown {
  let node = root;
  for (const raw of path.split(".")) {
    const array = raw.endsWith("[]");
    const key = (array ? raw.slice(0, -2) : raw).replaceAll("{id}", id);
    if (key) node = node && typeof node === "object" && Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined;
    if (array && !Array.isArray(node)) throw new MapError("map path does not reach an array");
  }
  return node;
}

function arrayAt(files: Record<string, unknown>, spec: string, id = ""): unknown[] {
  const at = spec.indexOf(":");
  const alias = spec.slice(0, at);
  if (!Object.hasOwn(files, alias)) throw new MapError("map path names no loaded file");
  const values = walk(files[alias], spec.slice(at + 1), id);
  if (!Array.isArray(values)) throw new MapError("fixture field is not an array");
  return values;
}

function idOf(value: unknown): string {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof id !== "string" || !id || id !== id.trim() || /[\r\n]/.test(id)) throw new MapError("missing or invalid ID");
  return id;
}

function textOf(value: unknown): string {
  if (value == null) return "";
  if (typeof value !== "string") throw new MapError("fixture text must be a string");
  return value;
}

function candidate(entry: unknown, id: string, title: string, excerpt?: string): Candidate {
  return { id: idOf(walk(entry, id)), title: textOf(walk(entry, title)), excerpt: excerpt ? textOf(walk(entry, excerpt)) : "" };
}

export function adapt(files: Record<string, unknown>, value: unknown): JudgeQuery[] {
  const map = readMap(value);
  return arrayAt(files, map.queries).map((item) => {
    const id = idOf(walk(item, map.id));
    const text = textOf(walk(item, map.text));
    const research = walk(item, map.research);
    if (!text.trim() || typeof research !== "boolean") throw new MapError("query needs nonempty text and a boolean research flag");
    const pool = arrayAt(files, map.pool, id).map((entry) => candidate(entry, map.pool_id, map.pool_title, map.pool_excerpt));
    const byId = new Map(pool.map((page) => [page.id, page]));
    const twg = arrayAt(files, map.twg, id).map((entry) => {
      // An ID-only baseline hit uses the pool's text. A hit with its own text
      // must agree with the pool, so the blind judge sees the same page once.
      const hit = typeof entry === "string" ? { id: idOf(entry), title: "", excerpt: "" }
        : candidate(entry, map.twg_id ?? "id", map.twg_title ?? "title", map.twg_excerpt);
      const shared = byId.get(hit.id);
      if (!shared) return hit;
      if ((hit.title && (hit.title !== shared.title || hit.excerpt !== shared.excerpt)) || (hit.excerpt && hit.excerpt !== shared.excerpt)) {
        throw new MapError("a shared page has different text across arms");
      }
      return shared;
    });
    return { id, text, research, pool, twg };
  });
}

function identifiedPages(pages: Candidate[]): boolean {
  return pages.every((page) => page.title.trim()) && new Set(pages.map((page) => page.id)).size === pages.length;
}

export function validateAcceptanceFixture(queries: JudgeQuery[]): void {
  const texts = new Set(queries.map((query) => query.text.trim().replace(/\s+/g, " ")));
  if (queries.length !== 20 || new Set(queries.map((query) => query.id)).size !== 20 || texts.size !== 20
    || queries.filter((query) => query.research).length !== 5) {
    throw new MapError("acceptance needs 20 unique queries, including five research queries");
  }
  for (const { pool, twg } of queries) {
    if (!pool.length || !identifiedPages(pool)) throw new MapError("each query needs a nonempty pool of unique titled pages");
    if (twg.length !== 3 || !identifiedPages(twg)) throw new MapError("each query needs three distinct, resolved baseline hits");
  }
}

export interface ArmScore { p3: number; research_p3: number; hit_queries: Set<string> }

export function score(queries: readonly JudgeQuery[], top: (q: JudgeQuery) => readonly string[], onTopic: (query: string, page: string) => boolean): ArmScore {
  const result: ArmScore = { p3: 0, research_p3: 0, hit_queries: new Set() };
  for (const query of queries) {
    const hits = top(query).slice(0, 3).filter((page) => onTopic(query.id, page)).length;
    result.p3 += hits;
    if (query.research) result.research_p3 += hits;
    if (hits) result.hit_queries.add(query.id);
  }
  return result;
}

const median = (values: number[]) => (values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! : 0);

// The five #1020 criteria, verbatim thresholds from the issue, with the local
// arm in the place of the model arm. Latency is the ranking time per query.
export function criteria(local: ArmScore, twg: ArmScore, errors: number, latencies: number[]) {
  const twgHitLocalMiss = [...twg.hit_queries].filter((id) => !local.hit_queries.has(id)).length;
  const latency_median_ms = median(latencies);
  const latency_max_ms = latencies.length ? Math.max(...latencies) : 0;
  return {
    p3: local.p3, p3_twg: twg.p3, research_p3: local.research_p3, research_p3_twg: twg.research_p3,
    twg_hit_arm_miss_queries: twgHitLocalMiss, ranker_errors: errors, latency_median_ms, latency_max_ms,
    pass: {
      p3: local.p3 >= 0.9 * twg.p3,
      research: local.research_p3 >= twg.research_p3 - 1,
      twg_hit_arm_miss: twgHitLocalMiss <= 2,
      zero_errors: errors === 0,
      latency: latency_median_ms <= 15_000 && latency_max_ms < 45_000,
    },
  };
}
