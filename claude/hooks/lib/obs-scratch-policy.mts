// Issue #1083. Pure policy of obs-scratch-guard.mts: every file a claude-obs run writes or
// passes to the broker lies directly in the run's own directory obs-<agent_id>, under the
// session scratchpad when the hook payload names one (scratchpad_dir), else under any
// absolute directory whose last segment is that name. String operations only, so a
// Windows payload is judged the same on every host; the platform is a parameter.
// No reason or line built here quotes a tool_input path or command.

export const OBS_AGENT = "claude-obs";
export const DENY_TAG = "[obs-scratch]";
export const CONTEXT_PREFIX = "Observation scratch directory";
// The documented, read-only lookup of the Claude home in claude-obs.md (Filing); exact text only.
const CLAUDE_HOME_ECHO = 'echo "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"';
// The file flags of the eight allowlisted broker verbs: create/validate and stitch.
const FILE_FLAGS = ["--body-file", "--out", "--candidates", "--decisions"];
const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LEAF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Characters a word may carry outside quotes; every other ASCII character is a shell operator, glob or
// expansion. Non-ASCII is literal to bash (a stored broker path may hold a profile name with an umlaut).
const UNQUOTED = /^(?:[A-Za-z0-9\-_.,/:=+@%]|[^\x00-\x7f])$/u;
// Expansion, escapes and control characters are refused anywhere, quoted or not.
const NEVER = /[\x00-\x1f\x7f$`\\]/;

export interface ScratchTarget {
  // obs-<agent_id>
  readonly name: string;
  // The session scratchpad in forward-slash form without a trailing slash, or null.
  readonly scratchpad: string | null;
  // <scratchpad>/obs-<agent_id>, or null without a scratchpad.
  readonly dir: string | null;
}
export type ScratchIssue = "path" | "shell";

export function scratchDirName(agentId: unknown): string | null {
  return typeof agentId === "string" && AGENT_ID.test(agentId) ? `obs-${agentId}` : null;
}

// The segments of an absolute path ("C:" or "" first), or null for a relative, dotted,
// doubled-separator or control-character path. Backslashes count as separators.
function segmentsOf(value: unknown): string[] | null {
  if (typeof value !== "string" || !value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) return null;
  const parts = value.replace(/\\/g, "/").split("/");
  if (!/^(?:[A-Za-z]:)?$/.test(parts[0]!) || parts.length < 2) return null;
  return parts.slice(1).some((part) => part === "" || part === "." || part === "..") ? null : parts;
}

export function scratchTarget(agentId: unknown, scratchpadDir: unknown): ScratchTarget | "no-id" | "bad-scratchpad" {
  const name = scratchDirName(agentId);
  if (!name) return "no-id";
  if (scratchpadDir === undefined || scratchpadDir === null) return { name, scratchpad: null, dir: null };
  if (typeof scratchpadDir !== "string") return "bad-scratchpad";
  // Strip trailing separators with a loop: /[\\/]+$/ backtracks quadratically (Sonar S8786).
  let end = scratchpadDir.length;
  while (end > 0 && (scratchpadDir[end - 1] === "/" || scratchpadDir[end - 1] === "\\")) end--;
  const trimmed = scratchpadDir.slice(0, end);
  const parts = trimmed.length <= 1024 ? segmentsOf(trimmed) : null;
  if (!parts) return "bad-scratchpad";
  const scratchpad = parts.join("/");
  return { name, scratchpad, dir: `${scratchpad}/${name}` };
}

export function scratchPathIssue(filePath: unknown, target: ScratchTarget, platform: string): "path" | null {
  const parts = segmentsOf(filePath);
  if (!parts || parts.length < 3 || !LEAF.test(parts.at(-1)!) || parts.at(-2) !== target.name) return "path";
  if (target.scratchpad === null) return null;
  const base = parts.slice(0, -2).join("/");
  const same = platform === "win32" ? base.toLowerCase() === target.scratchpad.toLowerCase() : base === target.scratchpad;
  return same ? null : "path";
}

// The words bash would pass, or null when the command uses anything but literal words:
// expansion, escapes, newlines, an unterminated quote, or an unquoted operator or glob.
function wordsOf(command: string): string[] | null {
  if (command.length > 65536 || NEVER.test(command)) return null;
  const words: string[] = [];
  let word = "", inWord = false, quote = "";
  for (const ch of command) {
    if (quote) { if (ch === quote) quote = ""; else word += ch; continue; }
    if (ch === " ") { if (inWord) words.push(word); word = ""; inWord = false; continue; }
    if (ch === "'" || ch === '"') { quote = ch; inWord = true; continue; }
    if (!UNQUOTED.test(ch)) return null;
    word += ch; inWord = true;
  }
  if (quote) return null;
  if (inWord) words.push(word);
  return words;
}

export function scratchCommandIssue(command: unknown, target: ScratchTarget, platform: string): ScratchIssue | null {
  if (typeof command !== "string") return "shell";
  if (command.trim() === CLAUDE_HOME_ECHO) return null;
  const words = wordsOf(command);
  if (!words) return "shell";
  for (let i = 0; i < words.length; i++) {
    if (FILE_FLAGS.some((flag) => words[i]!.startsWith(`${flag}=`))) return "shell";
    if (FILE_FLAGS.includes(words[i]!) && scratchPathIssue(words[i + 1], target, platform)) return "path";
  }
  return null;
}

const where = (target: ScratchTarget): string => target.dir
  ? `${target.dir}/`
  : `a directory named ${target.name} directly under your assigned scratch space`;
const RETRY = "One corrected retry is allowed; a second refusal is OBS-RESULT: failed obs-scratch refused.";

export function scratchDenyReason(issue: ScratchIssue, target: ScratchTarget): string {
  return issue === "path"
    ? `${DENY_TAG} Write and pass only files directly in ${where(target)}, each with a plain file name (letters, digits, ".", "_", "-"). ${RETRY}`
    : `${DENY_TAG} Run one broker command with literal arguments: no "$", backtick, backslash, newline, unquoted shell operator, redirection or glob, `
      + `and each file flag (--body-file, --out, --candidates, --decisions) followed by a separate path directly in ${where(target)}. ${RETRY}`;
}

export const NO_TARGET_REASON = {
  "no-id": `${DENY_TAG} This observation run has no valid agent id, so it has no scratch directory and may not run Write or Bash; report OBS-RESULT: failed obs-scratch without agent id.`,
  "bad-scratchpad": `${DENY_TAG} The session scratchpad path is unusable, so this run has no scratch directory and may not run Write or Bash; report OBS-RESULT: failed obs-scratch without scratch directory.`,
} as const;

export function scratchContextLine(target: ScratchTarget): string {
  const rule = "write and pass every file of this run (body, stitch receipt, stitch decisions) directly in it, each with a plain file name; "
    + `the ${DENY_TAG} guard refuses any other path.`;
  return target.dir
    ? `${CONTEXT_PREFIX}: ${target.dir}/ - ${rule}`
    : `${CONTEXT_PREFIX} name: ${target.name} - use a directory of that name directly under your assigned scratch space; ${rule}`;
}
