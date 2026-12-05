import assert from "node:assert/strict";
import test from "node:test";

import { BAD_AGENT_ID, BAD_BIONIC_ID, BAD_THREAD_ID, NESTED_RUNTIME, NO_SESSION, runtimeIdentity, TASK_THREAD_MISMATCH } from "./runtime-identity.mts";
import { CLAUDE_PID, claudeUnderCodex, codexUnderClaude, NESTED_ENV, table, THREAD } from "./runtime-fixture.mts";

// Issue #471: the runtime of the calling process decides first, then its identity.
const LEAF = 400;
const OTHER_THREAD = "019a2b3c-4d5e-7f60-8123-000000000099";
const untouched = () => { throw new Error("the process table must not be read"); };

test("a Codex thread with an inherited Claude Code id resolves the Codex thread when codex is the nearest ancestor (issue #471)", () => {
  assert.deepEqual(runtimeIdentity(NESTED_ENV, { pid: LEAF, processTable: () => codexUnderClaude(LEAF), platform: "darwin" }),
    { ok: true, runtime: "codex", id: THREAD, source: "CODEX_THREAD_ID" });
});

test("a Claude Code id with an inherited Codex thread resolves the Claude session when CLAUDE_PID is the nearest ancestor (reverse case)", () => {
  assert.deepEqual(runtimeIdentity(NESTED_ENV, { pid: LEAF, processTable: () => claudeUnderCodex(LEAF), platform: "darwin" }),
    { ok: true, runtime: "claude", id: "s-self", source: "CLAUDE_CODE_SESSION_ID" });
});

test("both markers without a decidable ancestry refuse with the fixed nested-runtime reason and never fall back", () => {
  const refused = { ok: false, code: "nested-undecided", error: NESTED_RUNTIME };
  assert.deepEqual(runtimeIdentity(NESTED_ENV, { pid: LEAF, processTable: () => null }), refused);
  // Thirteen shells between the leaf and the codex process: beyond the walk's bound.
  const shells: [number, number, string][] = Array.from({ length: 13 }, (_, i) => [1000 + i, 1001 + i, "/bin/bash"]);
  const deep = table([[LEAF, 1000, "node"], ...shells, [1013, 1, "codex"]]);
  assert.deepEqual(runtimeIdentity(NESTED_ENV, { pid: LEAF, processTable: () => deep }), refused);
  // A command line that cannot be read could hide a codex: no guess past it.
  const unreadable = table([[LEAF, 300, "node"], [300, 200, null], [200, 1, "codex"]]);
  assert.deepEqual(runtimeIdentity(NESTED_ENV, { pid: LEAF, processTable: () => unreadable }), refused);
  // Without CLAUDE_PID the Claude Code process cannot be placed in the chain.
  const { CLAUDE_PID: _, ...noPid } = NESTED_ENV;
  assert.deepEqual(runtimeIdentity(noPid, { pid: LEAF, processTable: untouched }), refused);
  // A CLAUDE_PID that is not a process id places nothing either.
  for (const pid of ["abc", "1.5", "-4", "1", ""]) {
    assert.deepEqual(runtimeIdentity({ ...NESTED_ENV, CLAUDE_PID: pid }, { pid: LEAF, processTable: untouched }), refused, pid);
  }
});

test("the Claude Code process met first is Claude only below a recognised codex, so an unrecognised Codex is refused, not taken as Claude", () => {
  const refused = { ok: false, code: "nested-undecided", error: NESTED_RUNTIME };
  const codex = { ok: true, runtime: "codex", id: THREAD, source: "CODEX_THREAD_ID" };
  const claude = { ok: true, runtime: "claude", id: "s-self", source: "CLAUDE_CODE_SESSION_ID" };
  const identity = (processTable: () => ReturnType<typeof table>, platform: NodeJS.Platform = "darwin") =>
    runtimeIdentity(NESTED_ENV, { pid: LEAF, processTable, platform });
  // A renamed Codex binary between the leaf and Claude Code: before, the walk met CLAUDE_PID and spoke for Claude.
  assert.deepEqual(identity(() => codexUnderClaude(LEAF, "/opt/codex/codex-aarch64-apple-darwin")), refused);
  // A Windows command line with an unquoted path that has a space: the split cannot read the program.
  const unquoted = table([[Number(CLAUDE_PID), 1, "claude.exe"], [150, Number(CLAUDE_PID), "bash.exe"],
    [200, 150, "C:\\Program Files\\Codex\\codex.exe exec"], [300, 200, "powershell.exe"], [LEAF, 300, "node.exe"]]);
  assert.deepEqual(identity(() => unquoted, "win32"), refused);
  // On macOS ps comm keeps a path with spaces whole, so its codex is recognised.
  assert.deepEqual(identity(() => codexUnderClaude(LEAF, "/Applications/Codex Tools.app/Contents/MacOS/codex")), codex);
  // The reverse nesting stays Claude, also with a spaced path; without a codex above Claude it is refused.
  assert.deepEqual(identity(() => claudeUnderCodex(LEAF, "/Applications/Codex Tools.app/Contents/MacOS/codex")), claude);
  assert.deepEqual(identity(() => claudeUnderCodex(LEAF, "/opt/codex/codex-aarch64-apple-darwin")), refused);
});

test("only CLAUDE_CODE_SESSION_ID, with CODEX_COMPANION_* names present, is a Claude session without reading the process table", () => {
  const env = { CLAUDE_CODE_SESSION_ID: "s-self", CLAUDE_PID: "100", CODEX_COMPANION_SESSION_ID: "x", CODEX_COMPANION_TRANSCRIPT_PATH: "/tmp/t" };
  assert.deepEqual(runtimeIdentity(env, { processTable: untouched }),
    { ok: true, runtime: "claude", id: "s-self", source: "CLAUDE_CODE_SESSION_ID" });
  assert.deepEqual(runtimeIdentity({ CODEX_THREAD_ID: THREAD }, { processTable: untouched }),
    { ok: true, runtime: "codex", id: THREAD, source: "CODEX_THREAD_ID" });
  assert.deepEqual(runtimeIdentity({}, { processTable: untouched }), { ok: false, code: "none", error: NO_SESSION });
});

test("KHEREP_SESSION_ID alone is a node Codex run; with a matching or unknown task thread it stays the identity; with another thread it is refused", () => {
  const node = { ok: true, runtime: "codex", id: "task-00000000", source: "KHEREP_SESSION_ID" };
  assert.deepEqual(runtimeIdentity({ KHEREP_SESSION_ID: "task-00000000" }, { processTable: untouched }), node);
  const env = { KHEREP_SESSION_ID: "task-00000000", CODEX_THREAD_ID: THREAD };
  assert.deepEqual(runtimeIdentity(env, { processTable: untouched, taskThreadOf: () => undefined }), node);
  assert.deepEqual(runtimeIdentity(env, { processTable: untouched, taskThreadOf: () => THREAD }), node);
  assert.deepEqual(runtimeIdentity(env, { processTable: untouched, taskThreadOf: () => OTHER_THREAD }),
    { ok: false, code: "task-thread-mismatch", error: TASK_THREAD_MISMATCH });
});

test("a CODEX_THREAD_ID that cannot name a file is refused", () => {
  assert.deepEqual(runtimeIdentity({ CODEX_THREAD_ID: "../escape" }, { processTable: untouched }),
    { ok: false, code: "bad-thread-id", error: BAD_THREAD_ID });
});

// ADAPTER-001: the Bionic marker is Bionic's own marker, checked first, and the
// registry record - not the variable - is the identity (msg-resolve.mts).
const BIONIC_ID = "019a2b3c-4d5e-7f60-8123-456789abcdef";

test("KHEREP_BIONIC_SESSION_ID alone is a Bionic session, without reading the process table (ADAPTER-001)", () => {
  assert.deepEqual(runtimeIdentity({ KHEREP_BIONIC_SESSION_ID: BIONIC_ID }, { processTable: untouched }),
    { ok: true, runtime: "bionic", id: BIONIC_ID, source: "KHEREP_BIONIC_SESSION_ID" });
  // An empty marker is no marker: the fixed no-session reason names it.
  assert.deepEqual(runtimeIdentity({ KHEREP_BIONIC_SESSION_ID: "" }, { processTable: untouched }),
    { ok: false, code: "none", error: NO_SESSION });
  assert.match(NO_SESSION, /KHEREP_BIONIC_SESSION_ID \(Bionic\) or KHEREP_AGENT_SESSION_ID \(a registered agent runtime\) is set; a Codex session may pass --from/);
});

test("a Bionic marker with any other marker is an undecidable nesting and never falls back (ADAPTER-001)", () => {
  const refused = { ok: false, code: "nested-undecided", error: NESTED_RUNTIME };
  for (const other of [
    { CLAUDE_CODE_SESSION_ID: "s-self" },
    { CODEX_THREAD_ID: THREAD },
    { KHEREP_SESSION_ID: "task-00000000" },
    { CLAUDE_CODE_SESSION_ID: "s-self", CODEX_THREAD_ID: THREAD, KHEREP_SESSION_ID: "task-00000000" },
  ]) {
    // The Bionic branch decides before the ancestry walk, so no process table is read.
    assert.deepEqual(runtimeIdentity({ KHEREP_BIONIC_SESSION_ID: BIONIC_ID, ...other }, { processTable: untouched }), refused, JSON.stringify(other));
  }
});

test("a KHEREP_BIONIC_SESSION_ID that cannot name a file is refused (ADAPTER-001)", () => {
  for (const id of ["../escape", "x".repeat(129), "a/b", "_leading", ".hidden"]) {
    assert.deepEqual(runtimeIdentity({ KHEREP_BIONIC_SESSION_ID: id }, { processTable: untouched }),
      { ok: false, code: "bad-bionic-id", error: BAD_BIONIC_ID }, id);
  }
  assert.match(BAD_BIONIC_ID, /KHEREP_BIONIC_SESSION_ID is not a plain session id; nothing was sent/);
});

// Issue #1156: KHEREP_AGENT_SESSION_ID is the marker of any registered agent
// runtime. Like the Bionic marker it is checked first, and the record in
// agent-sessions/ - not the variable - is the identity (msg-resolve.mts).
const AGENT_ID = "019a2b3c-4d5e-7f60-8123-456789abcdef";

test("KHEREP_AGENT_SESSION_ID alone is an agent session, without reading the process table (issue #1156)", () => {
  assert.deepEqual(runtimeIdentity({ KHEREP_AGENT_SESSION_ID: AGENT_ID }, { processTable: untouched }),
    { ok: true, runtime: "agent", id: AGENT_ID, source: "KHEREP_AGENT_SESSION_ID" });
  // An empty marker is no marker: the fixed no-session reason names it.
  assert.deepEqual(runtimeIdentity({ KHEREP_AGENT_SESSION_ID: "" }, { processTable: untouched }),
    { ok: false, code: "none", error: NO_SESSION });
  assert.match(NO_SESSION, /KHEREP_AGENT_SESSION_ID \(a registered agent runtime\) is set; a Codex session may pass --from/);
});

test("an agent marker with any other marker is an undecidable nesting and never falls back (issue #1156)", () => {
  const refused = { ok: false, code: "nested-undecided", error: NESTED_RUNTIME };
  for (const other of [
    { CLAUDE_CODE_SESSION_ID: "s-self" },
    { CODEX_THREAD_ID: THREAD },
    { KHEREP_SESSION_ID: "task-00000000" },
    { KHEREP_BIONIC_SESSION_ID: BIONIC_ID },
    { CLAUDE_CODE_SESSION_ID: "s-self", CODEX_THREAD_ID: THREAD, KHEREP_SESSION_ID: "task-00000000" },
  ]) {
    // The agent branch decides before the ancestry walk, so no process table is read.
    assert.deepEqual(runtimeIdentity({ KHEREP_AGENT_SESSION_ID: AGENT_ID, ...other }, { processTable: untouched }), refused, JSON.stringify(other));
  }
});

test("a KHEREP_AGENT_SESSION_ID that cannot name a file is refused (issue #1156)", () => {
  for (const id of ["../escape", "x".repeat(129), "a/b", "_leading", ".hidden"]) {
    assert.deepEqual(runtimeIdentity({ KHEREP_AGENT_SESSION_ID: id }, { processTable: untouched }),
      { ok: false, code: "bad-agent-id", error: BAD_AGENT_ID }, id);
  }
  assert.match(BAD_AGENT_ID, /KHEREP_AGENT_SESSION_ID is not a plain session id; nothing was sent/);
});

test("the Windows program match recognises codex.exe in a quoted command line", () => {
  const windows = table([[100, 1, "\"C:\\Program Files\\Claude\\claude.exe\""], [150, 100, "C:\\Git\\bin\\bash.exe -c codex"],
    [200, 150, "\"C:\\Users\\x\\AppData\\Local\\Codex Bin\\Codex.EXE\" exec --sandbox workspace-write"],
    [300, 200, "powershell.exe -NoProfile -Command node cli.mts"], [LEAF, 300, "node.exe cli.mts msg send"]]);
  const env = { ...NESTED_ENV, CLAUDE_PID: "100" };
  assert.deepEqual(runtimeIdentity(env, { pid: LEAF, processTable: () => windows, platform: "win32" }),
    { ok: true, runtime: "codex", id: THREAD, source: "CODEX_THREAD_ID" });
});
