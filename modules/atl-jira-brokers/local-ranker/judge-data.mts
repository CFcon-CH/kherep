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
  queries: string; id: string; text: string; research?: string;
  pool: string; pool_id: string; pool_title: string; pool_excerpt?: string;
  twg: string; twg_id?: string; twg_title?: string; twg_excerpt?: string;
}

export interface Candidate { id: string; title: string; excerpt: string }
export interface JudgeQuery { id: string; text: string; research: boolean; pool: Candidate[]; twg: Candidate[] }

export class MapError extends Error { override name = "MapError"; }

function walk(root: unknown, path: string, id = ""): unknown {
  let node = root;
  for (const raw of path.split(".").filter(Boolean)) {
    const array = raw.endsWith("[]");
    const key = (array ? raw.slice(0, -2) : raw).replaceAll("{id}", id);
    if (key) node = node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined;
    if (array && !Array.isArray(node)) throw new MapError("map path does not reach an array");
  }
  return node;
}

function resolve(files: Record<string, unknown>, spec: string, id = ""): unknown {
  const at = spec.indexOf(":");
  if (at < 1 || !(spec.slice(0, at) in files)) throw new MapError("map path names no loaded file");
  return walk(files[spec.slice(0, at)], spec.slice(at + 1), id);
}

const str = (value: unknown) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

export function adapt(files: Record<string, unknown>, map: JudgeMap): JudgeQuery[] {
  const queries = resolve(files, map.queries) as unknown[];
  return queries.map((item) => {
    const id = str(walk(item, map.id));
    const text = str(walk(item, map.text));
    if (!id || !text) throw new MapError("a query has no id or text under the map");
    const candidate = (entry: unknown, f: { id?: string; title?: string; excerpt?: string }): Candidate => (typeof entry === "string"
      ? { id: entry, title: "", excerpt: "" }
      : { id: str(walk(entry, f.id ?? "id")), title: str(walk(entry, f.title ?? "title")), excerpt: f.excerpt ? str(walk(entry, f.excerpt)) : "" });
    const pool = (resolve(files, map.pool, id) as unknown[]).map((e) => candidate(e, { id: map.pool_id, title: map.pool_title, excerpt: map.pool_excerpt }));
    const byId = new Map(pool.map((c) => [c.id, c]));
    // A twg hit known only by id borrows its text from the pool when it is there.
    const twg = (resolve(files, map.twg, id) as unknown[]).map((e) => candidate(e, { id: map.twg_id, title: map.twg_title, excerpt: map.twg_excerpt }))
      .map((c) => (c.title ? c : byId.get(c.id) ?? c));
    return { id, text, research: Boolean(map.research && walk(item, map.research)), pool, twg };
  });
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
