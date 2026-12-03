// The model child's remaining edges (issue #1020): the resolver's POSIX and
// default paths, the candidate list without a user name, a model directory that
// resolves back into the workspace, and the sparse or broken answers of either
// CLI. No real claude or codex runs; synthetic text only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { codexEvents, modelCwd, modelCwdCandidates, parseClaude, resolveModelCli, workspaceRoot } from "./confluence-model-runner.mts";

const run = (stdout: string, code: number | null = 0, stderr = "") => ({ code, stdout, stderr, timedOut: false });

test("resolver on POSIX: PATH (also as Path), then ~/.local/bin; no .exe suffix", () => {
  const lookup = (env: Record<string, string>, hit: string) => ({ env, platform: "linux", homedir: "/home/u", exists: (file: string) => file === hit });
  assert.equal(resolveModelCli("claude-code", lookup({ PATH: "/usr/bin:/opt/bin" }, "/opt/bin/claude")), "/opt/bin/claude");
  assert.equal(resolveModelCli("codex", lookup({ Path: "/opt/bin" }, "/opt/bin/codex")), "/opt/bin/codex");
  assert.equal(resolveModelCli("codex", lookup({}, "/home/u/.local/bin/codex")), "/home/u/.local/bin/codex");
  assert.throws(() => resolveModelCli("codex", lookup({ KHEREP_CODEX_BIN: "/missing/codex" }, "/opt/bin/codex")), /KHEREP_CODEX_BIN is not an absolute path/);
});

test("resolver on Windows: APPDATA and LOCALAPPDATA when set, the home folder otherwise", () => {
  const tried: string[] = [];
  const lookup = (env: Record<string, string>) => ({ env, platform: "win32", homedir: "C:\\Users\\u", exists: (file: string) => { tried.push(file); return false; } });
  assert.throws(() => resolveModelCli("claude-code", lookup({})), /claude not found/);
  assert.throws(() => resolveModelCli("claude-code", lookup({ APPDATA: "D:\\Roaming" })), /claude not found/);
  assert.throws(() => resolveModelCli("codex", lookup({ LOCALAPPDATA: "D:\\Local" })), /codex not found/);
  assert.deepEqual(tried, [
    "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
    "D:\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
    "D:\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe",
  ]);
});

test("resolver defaults: this process's environment, platform, home and file check", (t) => {
  const real = process.execPath;
  assert.equal(resolveModelCli("claude-code", { env: { KHEREP_CLAUDE_BIN: real } }), real);
  const before = process.env.KHEREP_CODEX_BIN;
  t.after(() => { if (before === undefined) delete process.env.KHEREP_CODEX_BIN; else process.env.KHEREP_CODEX_BIN = before; });
  process.env.KHEREP_CODEX_BIN = real;
  assert.equal(resolveModelCli("codex"), real);
});

test("candidates: USER when USERNAME is absent, sanitised; no user name means the temp directory only", () => {
  assert.deepEqual(modelCwdCandidates({ ProgramData: "C:\\ProgramData", USER: "a b/c" }, "win32"), [tmpdir(), path.join("C:\\ProgramData", "kherep", "a_b_c")]);
  assert.deepEqual(modelCwdCandidates({ ProgramData: "C:\\ProgramData" }, "win32"), [tmpdir()]);
  assert.deepEqual(modelCwdCandidates({ USERNAME: "u" }, "win32"), [tmpdir()]);
  assert.equal(modelCwdCandidates()[0], tmpdir());
});

test("workspaceRoot by default starts at the working directory", () => {
  const root = workspaceRoot();
  assert.ok(path.isAbsolute(root));
  assert.ok(path.resolve(process.cwd()).startsWith(root), "the root contains the working directory");
});

test("a candidate that is a link into the workspace is refused after its real path is read", async (t) => {
  const box = mkdtempSync(path.join(tmpdir(), "kherep-cwd-into-"));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const workspace = path.join(box, "workspace"), inside = path.join(workspace, "inner"), link = path.join(box, "link");
  mkdirSync(inside, { recursive: true });
  symlinkSync(inside, link, "junction");
  await assert.rejects(modelCwd([link], workspace), /lies inside the workspace/);
});

test("parseClaude: no stderr, a blank stderr, an error category, and a sparse but valid envelope", () => {
  assert.deepEqual(parseClaude(run("not json", 0)), { error: "claude exited with code 0" });
  assert.deepEqual(parseClaude(run("", 1, "\n  \n")), { error: "claude exited with code 1: " });
  assert.deepEqual(parseClaude(run(JSON.stringify({ is_error: true, subtype: "error_during_execution", api_error_status: null }), 0)),
    { error: "claude exited with code 0 (error_during_execution)" });
  assert.deepEqual(parseClaude(run(JSON.stringify({ subtype: "success", api_error_status: 529 }), 1)), { error: "claude exited with code 1 (success 529)" });
  assert.deepEqual(parseClaude(run(JSON.stringify({ is_error: false }), 2)), { error: "claude exited with code 2" });
  assert.deepEqual(parseClaude(run(JSON.stringify({ result: "x" }))), { error: "the served model is not a Haiku id: none reported" });
  assert.deepEqual(parseClaude(run(JSON.stringify({ modelUsage: { "claude-haiku-5-5": {} } }))), { text: "", model: "claude-haiku-5-5", usage: "in=0 out=0" });
});

test("codexEvents: blank lines are skipped, a garbled line is unreadable, missing token counts are zero", () => {
  assert.deepEqual(codexEvents(""), { usage: "" });
  assert.deepEqual(codexEvents(`\n${JSON.stringify({ type: "item.completed", item: {} })}\r\n${JSON.stringify({ usage: {} })}\n`), { usage: "in=0 out=0" });
  assert.deepEqual(codexEvents(`${JSON.stringify({ type: "thread.started" })}\n{garbled`), { error: "the codex event stream is unreadable" });
});
