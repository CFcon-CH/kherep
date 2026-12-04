import fs from 'node:fs';
import path from 'node:path';

// Issue #1144: only the tail of a transcript is ever read. A long session's transcript
// passed 1 GB, and a whole-file read on every shell call outran the 10 s dispatcher
// timeout, so nearly every shell call was denied.
export const FIRST_WINDOW = 1024 * 1024;
export const WINDOW_CAP = 64 * 1024 * 1024;

// `start` is the first byte offset the window covered, `size` the file size at open.
// A failed check or read sets `error` to a fixed reason, never a path or exception
// text, so a failure is never mistaken for an empty transcript.
export interface TranscriptTail { lines: string[]; start: number; size: number; error?: string }
export interface LastUserText { text: string; error?: string }

// The executed installation, never an event field or environment override,
// supplies the projects root. This does not authenticate a native session.
export function transcriptTail(transcriptPath: unknown, hooksDirectory: string, maxBytes: number): TranscriptTail {
  const refuse = (error: string): TranscriptTail => ({ lines: [], start: 0, size: 0, error });
  if (typeof transcriptPath !== 'string' || !path.isAbsolute(transcriptPath) || transcriptPath.includes('\0')) return refuse('invalid transcript path');
  try {
    const hooks = fs.realpathSync.native(hooksDirectory);
    if (path.basename(hooks) !== 'hooks') return refuse('untrusted hooks directory');
    const projects = path.join(path.dirname(hooks), 'projects');
    if (fs.realpathSync.native(projects) !== projects || !fs.statSync(projects).isDirectory()) return refuse('untrusted projects root');
    const file = fs.realpathSync.native(transcriptPath);
    if (!file.startsWith(`${projects}${path.sep}`)) return refuse('transcript outside projects root');
    const before = fs.lstatSync(transcriptPath, { bigint: true });
    if (!before.isFile()) return refuse('transcript is not a regular file');
    const fd = fs.openSync(file, 'r');
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) return refuse('transcript changed during open');
      const size = Number(opened.size);
      if (!Number.isSafeInteger(size) || size < 0) return refuse('transcript not readable');
      const start = Math.max(0, size - maxBytes);
      const bytes = Buffer.alloc(size - start);
      for (let at = 0; at < bytes.length;) {
        const read = fs.readSync(fd, bytes, at, bytes.length - at, start + at);
        if (read === 0) return refuse('transcript shrank during read');
        at += read;
      }
      // A window that starts mid-file begins with a partial line, possibly with a split
      // UTF-8 sequence: everything up to and including the first newline byte is dropped.
      // 0x0a never occurs inside a multibyte UTF-8 sequence.
      const cut = start > 0 ? bytes.indexOf(0x0a) : -1;
      if (start > 0 && cut < 0) return { lines: [], start, size };
      return { lines: bytes.toString('utf8', cut + 1).split(/\r?\n/).filter(Boolean), start, size };
    } finally { fs.closeSync(fd); }
  } catch { return refuse('transcript not readable'); }
}

export function humanText(text: string): string {
  // Public deliver-core markers also survive the task-admission/session-runner
  // wrappers. A peer row ends the search; it must not revive older approval.
  return /=== Kherep peer message |--- (?:end of )?message text \[|^(?:Task |Follow-up for task ).*via the Kherep Control Plane/m.test(text) ? '' : text;
}

// The text of the last user-role row in `lines`; '' for one without text (a tool_result,
// for example), undefined when there is no user-role row at all.
function lastUserRow(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    let row: { message?: { role?: unknown; content?: unknown } } | null;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    const message = row && row.message;
    if (!message || message.role !== 'user') continue;
    if (typeof message.content === 'string') return humanText(message.content);
    if (Array.isArray(message.content)) {
      const text = message.content
        .filter((block: { type?: unknown; text?: unknown } | null) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block: { text: string }) => block.text)
        .join('\n');
      if (text) return humanText(text);
    }
    return '';
  }
  return undefined;
}

// The last user-role row decides. The window grows fourfold from `first` until it holds
// a user-role row or reaches the start of the file. Past `cap`, or on a failed read, the
// result is '' with a reason: no approval, never an older row's.
export function lastUserText(transcriptPath: unknown, hooksDirectory: string, first = FIRST_WINDOW, cap = WINDOW_CAP): LastUserText {
  for (let window = Math.min(first, cap); ; window = Math.min(window * 4, cap)) {
    const tail = transcriptTail(transcriptPath, hooksDirectory, window);
    if (tail.error) return { text: '', error: tail.error };
    const text = lastUserRow(tail.lines);
    if (text !== undefined) return { text };
    if (tail.start === 0) return { text: '' };
    if (window >= cap) return { text: '', error: `no user message within the last ${cap} bytes` };
  }
}
