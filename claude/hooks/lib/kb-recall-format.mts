// Issue #1031. The contract strings of the automatic knowledge-space recall and
// the regexes that recognise them. Both runtimes print them byte-identically
// (lead decision, posted on the issue):
//
//   KB RECALL (backend=<backend>, hits=<n>):        first line, then <= 5 lines
//   <pageId> | <evidence label> | <title>
//   KB RECALL: no matching page (backend=<backend>)
//   KB RECALL unavailable: <reason>
//   KB RECALL skipped: privacy
//
// <backend> is the broker's semantic-trace backend= value, "twg" without a
// trace line. A hit list the privacy filter emptied renders "skipped: privacy",
// never "no matching page"; hits=<n> counts the printed lines only.
//
// Page titles are page content, so they are data: one line, cut to 120
// characters, title last so a "|" in it cannot shift the fields.
import { textOf, type TranscriptEntry } from "./turn-substance.mts";

export interface RecallHit { id: string; title: string; evidence: string }
export type RecallResult =
  | { outcome: "hits"; backend: string; hits: RecallHit[]; dropped: number; trace: string | null }
  | { outcome: "empty"; backend: string; trace: string | null }
  | { outcome: "unavailable"; reason: string; trace: string | null }
  | { outcome: "skipped-privacy" };

export const MAX_SHOWN = 5;
export const PRIVACY_SKIPPED = "KB RECALL skipped: privacy";
const TITLE_CHARS = 120;
const REASON_CHARS = 160;

// One line, collapsed whitespace, cut to max characters.
export function oneLine(value: string, max: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max).trimEnd() : line;
}

// A backend label never carries a character that would break the header regex.
export function backendLabel(value: string): string {
  return value.replace(/[,()\s]/g, "_").slice(0, 64) || "twg";
}

export const recallHeader = (backend: string, shown: number): string => `KB RECALL (backend=${backendLabel(backend)}, hits=${shown}):`;
export const recallEmpty = (backend: string): string => `KB RECALL: no matching page (backend=${backendLabel(backend)})`;
export const recallUnavailable = (reason: string): string => `KB RECALL unavailable: ${oneLine(reason, REASON_CHARS) || "unknown reason"}`;

// The header of a delivered recall: a search ran and answered.
export const RECALL_DELIVERED = /^(?:KB RECALL \(backend=[^,()\s]+, hits=[1-5]\):|KB RECALL: no matching page \(backend=[^()\s]+\))$/;
// Any first line of a recall block, delivered or not.
const RECALL_LINE = /^(?:KB RECALL \(backend=[^,()\s]+, hits=[1-5]\):|KB RECALL: no matching page \(backend=[^()\s]+\)|KB RECALL unavailable: .+|KB RECALL skipped: privacy)$/;
const HIT_LINE = /^[A-Za-z0-9-]{1,32} \| [^|\r\n]* \| .*$/;

export function isRecallLine(line: string): boolean {
  return RECALL_LINE.test(line.trim());
}

export function hasRecallBlock(text: string): boolean {
  return text.split(/\r?\n/).some(isRecallLine);
}

// Removes every recall block (its first line and the hit lines under it).
export function stripRecall(text: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const line of text.split(/\r?\n/)) {
    if (isRecallLine(line)) { inBlock = true; continue; }
    if (inBlock && HIT_LINE.test(line.trim())) continue;
    inBlock = false;
    out.push(line);
  }
  return out.join("\n");
}

// Hits whose title the predicate calls private are left out and counted.
export function withoutPrivateTitles(result: RecallResult, isPrivate: (title: string) => boolean): RecallResult {
  if (result.outcome !== "hits") return result;
  const kept = result.hits.filter((hit) => !isPrivate(hit.title));
  return { ...result, hits: kept, dropped: result.dropped + result.hits.length - kept.length };
}

// The outcome as the log names it: an emptied hit list is a privacy skip.
export function outcomeLabel(result: RecallResult): "hits" | "empty" | "unavailable" | "skipped-privacy" {
  if (result.outcome === "hits" && !result.hits.length) return "skipped-privacy";
  return result.outcome;
}

export function renderBlock(result: RecallResult): string {
  if (result.outcome === "skipped-privacy") return PRIVACY_SKIPPED;
  if (result.outcome === "empty") return recallEmpty(result.backend);
  if (result.outcome === "unavailable") return recallUnavailable(result.reason);
  const shown = result.hits.slice(0, MAX_SHOWN);
  if (!shown.length) return PRIVACY_SKIPPED;
  return [
    recallHeader(result.backend, shown.length),
    ...shown.map((hit) => `${oneLine(hit.id, 32)} | ${oneLine(hit.evidence, 80).replace(/\|/g, "/")} | ${oneLine(hit.title, TITLE_CHARS)}`),
  ].join("\n");
}

// The first lines of the UserPromptSubmit hook contexts of the ending turn.
// Searched from the last real prompt entry (type "user" with prompt content),
// not from where endingTurn cuts: a queued prompt (an api-request-blob entry with
// role "user") may follow the attachment and would hide it (#1031 review M3).
// Only the FIRST line of a context counts, so a peer text that quotes a header
// further down does not read as a delivered recall. The attachment format is
// undocumented; when it changes nothing matches and the Stop hook falls back
// to asking for a manual search.
export function recallFirstLines(entries: TranscriptEntry[], from: number): string[] {
  const lines: string[] = [];
  // No prompt entry: nothing belongs to this turn, so no recall counts.
  if (from < 0) return lines;
  for (const entry of entries.slice(from + 1)) {
    const attachment = entry && entry.type === "attachment" ? entry.attachment as Record<string, unknown> | undefined : undefined;
    if (!attachment || attachment.type !== "hook_additional_context" || attachment.hookEvent !== "UserPromptSubmit") continue;
    const content = Array.isArray(attachment.content) ? attachment.content : [attachment.content];
    for (const item of content) if (typeof item === "string") lines.push(item.split(/\r?\n/, 1)[0]!.trim());
  }
  return lines;
}

// The last entry the user typed: type "user", prompt content, not meta, not a
// tool result. -1 when there is none.
export function lastPromptIndex(entries: TranscriptEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || entry.type !== "user" || entry.isMeta === true) continue;
    const msg = entry.message;
    if (!msg || msg.role !== "user") continue;
    if (typeof msg.content === "string") return i;
    if (Array.isArray(msg.content) && msg.content.some((b) => b && (b as { type?: unknown }).type === "text")) return i;
  }
  return -1;
}

export function promptText(entries: TranscriptEntry[], index: number): string {
  return index >= 0 ? textOf(entries[index]!.message) : "";
}
