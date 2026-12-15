// Issue #1031. Deterministic gates of the automatic knowledge-space recall,
// shared by the prompt hook, the dispatch hook and the Stop hook. No model
// call: a prompt is banal, private or searchable by these rules alone.
//
// Banal (lead decision): empty after the harness payloads are stripped; a
// slash command; under 25 characters or under 4 word tokens unless an issue
// key or page id is present; or nothing but acknowledgements (ok, ja, nein,
// danke, weiter, los, yes, no, thanks, go, done, do it).
import { createHash } from "node:crypto";

import { dispatchIsPrivate } from "./dispatch-policy.mts";
import { stripRecall } from "./kb-recall-format.mts";
import type { EnvLike, ScopePayload } from "./workspace-scope.mts";

// Lead decision 2 fallback, taken in #1039: in desktop auto mode every Agent
// call rewritten through PreToolUse updatedInput was refused once and had to be
// re-issued. "subagentStart" (the default) leaves the brief unchanged and the
// block in the state file for the SubagentStart hook kb-recall-subagent.mts
// (lib/kb-recall-fallback.mts); "updatedInput" restores the brief rewrite.
export const DISPATCH_DELIVERY: "updatedInput" | "subagentStart" = "subagentStart";

export const QUERY_CHARS = 600;
const BANAL_CHARS = 25;
const BANAL_TOKENS = 4;
const LONG_FENCE_LINES = 20;
// The Control Plane can resume Claude with wakeText() as the entire prompt.
const PEER_WAKE_NOTICE = /^Kherep: [1-9]\d* new message\(s\) from other agent sessions arrived\. They are delivered in this turn\.$/;
const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";
const HARNESS_TAGS = [
  "system-reminder", "task-notification", "ci-monitor-event", "side-sessions-event", "local-command-stdout", "local-command-stderr",
  "local-command-caveat", "command-name", "command-message", "command-args", "bash-input", "bash-stdout", "bash-stderr",
];
const HARNESS_BLOCK = new RegExp(`<(${HARNESS_TAGS.join("|")})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, "g");
const PASTED_MARKER = /^\s*<\/?pasted_content\b[^>]*>\s*$/;
const HARNESS_NOTICE = /^\[(?:Request interrupted|SYSTEM NOTIFICATION)/;
const SLASH_COMMAND = /^\/[A-Za-z]/;
const WORD = /[\p{L}\p{N}]{2,}/gu;
const KEY_OR_ID = /\b[A-Z]{2,10}-\d+\b|#\d+|\b\d{6,}\b/;
const ACK = "(?:ok|ja|nein|danke|weiter|los|yes|no|thanks|go|done|do it)";
const ACK_ONLY = new RegExp(`^${ACK}(?:[\\s.,!?;:-]+${ACK})*[\\s.,!?;:-]*$`, "i");

export function recallEnabled(env: EnvLike = process.env): boolean {
  return String(env.KHEREP_RECALL ?? "").trim().toLowerCase() !== "off";
}

export function isPeerWakeNotice(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const text = raw.trim();
  if (text.startsWith(REMINDER_OPEN) && text.endsWith(REMINDER_CLOSE)) {
    return PEER_WAKE_NOTICE.test(text.slice(REMINDER_OPEN.length, -REMINDER_CLOSE.length).trim());
  }
  return PEER_WAKE_NOTICE.test(text);
}

// Drops standalone peer wake notices, long fenced blocks, pasted-content
// markers (their content stays), earlier recall blocks and RESEARCH FIRST lines.
function dropNoiseLines(text: string): string {
  const out: string[] = [];
  let fence: string[] | null = null;
  for (const line of stripRecall(text).split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      if (fence) {
        if (fence.length - 1 <= LONG_FENCE_LINES) out.push(...fence, line);
        fence = null;
      } else {
        fence = [line];
      }
      continue;
    }
    if (fence) { fence.push(line); continue; }
    if (PEER_WAKE_NOTICE.test(line.trim()) || PASTED_MARKER.test(line) || /^RESEARCH FIRST\b/.test(line)) continue;
    out.push(line);
  }
  if (fence) out.push(...fence);
  return out.join("\n");
}

export function cleanText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return dropNoiseLines(raw.replace(HARNESS_BLOCK, " ")).replace(/\s+/g, " ").trim();
}

export function isBanal(raw: unknown): boolean {
  const text = cleanText(raw);
  if (!text || HARNESS_NOTICE.test(text) || SLASH_COMMAND.test(text)) return true;
  const tokens = text.match(WORD) ?? [];
  if ((text.length < BANAL_CHARS || tokens.length < BANAL_TOKENS) && !KEY_OR_ID.test(text)) return true;
  return ACK_ONLY.test(text);
}

// The search query: the cleaned text, cut at a word boundary to 600 characters.
export function queryOf(raw: unknown): string {
  const text = cleanText(raw);
  if (text.length <= QUERY_CHARS) return text;
  const cut = text.lastIndexOf(" ", QUERY_CHARS);
  return (cut > 0 ? text.slice(0, cut) : text.slice(0, QUERY_CHARS)).trim();
}

// The one privacy predicate of the dispatch guard, on the raw text.
export function isPrivate(raw: string, payload: ScopePayload | null | undefined): boolean {
  return dispatchIsPrivate(raw, { ...(payload ?? {}), privacy: false });
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
