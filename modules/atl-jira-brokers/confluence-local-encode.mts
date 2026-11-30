// Pure parts of the `local` ranker (issue #1028): the pair ids the cross-encoder
// reads, and the order its scores give. No runtime, no filesystem, so both are
// tested exactly and are the same on every host.
//
// @huggingface/tokenizers has no truncation option. The query and the passage
// are therefore encoded without special tokens and assembled here with the
// XLM-R pair template <s> A </s> </s> B </s>, cutting the passage only
// ("only_second"): the query is always kept whole (lead decision 6).
import { MAX_POSITIONS, SPECIAL } from "./confluence-local-manifest.mts";
import type { PoolEntry } from "./confluence-semantic-pool.mts";

export class EncodeError extends Error {}

export function pairIds(query: readonly number[], passage: readonly number[], max = MAX_POSITIONS): number[] {
  const room = max - 4 - query.length;
  // At least one passage token must fit, or the score would rank the query alone.
  if (room < 1) throw new EncodeError("the query is too long for the local ranker");
  return [SPECIAL.cls, ...query, SPECIAL.sep, SPECIAL.sep, ...passage.slice(0, room), SPECIAL.sep];
}

// What the model scores against the query: the title, then the excerpt the
// pool carries (empty for title-only candidates).
export const passageOf = (entry: Pick<PoolEntry, "title" | "excerpt">): string =>
  entry.excerpt ? `${entry.title}\n${entry.excerpt}` : entry.title;

// The 0.01 grid of lead decision 3. Scores that differ only below it are a tie,
// so a device difference in the third decimal cannot reorder the result.
export function roundScore(logit: number): number {
  const rounded = Math.round(logit * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

// Descending by rounded score, then by pool position, then by page id.
export function rankOrder(entries: readonly Pick<PoolEntry, "id">[], scores: readonly number[]): number[] {
  if (scores.length !== entries.length) throw new EncodeError("the local ranker returned an invalid score");
  const rounded = scores.map(roundScore);
  return entries.map((_, i) => i).sort((a, b) => rounded[b]! - rounded[a]! || a - b
    || entries[a]!.id.localeCompare(entries[b]!.id, "en", { numeric: true }));
}
