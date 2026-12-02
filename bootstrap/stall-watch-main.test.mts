import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Issue #1084. The stall watch entry point as the workflow starts it: a missing token, a token without a valid
// repository (the run stops before any request), an import that is not the main module and a start through a
// symbolic link.

const entry = fileURLToPath(new URL("./stall-watch-main.mts", import.meta.url));

function scratch(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stall-watch-main-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// The inherited environment stays (coverage of the child counts), only the variables the entry reads are set here.
function start(args: string[], env: Record<string, string>) {
  const base = { ...process.env };
  for (const key of ["GITHUB_TOKEN", "GITHUB_API_URL", "GITHUB_REPOSITORY", "GITHUB_STEP_SUMMARY"]) delete base[key];
  return spawnSync(process.execPath, args, { env: { ...base, ...env }, encoding: "utf8", windowsHide: true });
}

test("a missing token exits 2 and appends the reason to the step summary", (t) => {
  const summary = path.join(scratch(t), "summary.md");
  fs.writeFileSync(summary, "earlier step\n");
  const result = start([entry], { GITHUB_STEP_SUMMARY: summary });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, "GITHUB_TOKEN is missing\n");
  assert.equal(fs.readFileSync(summary, "utf8"), "earlier step\n## Stall watch\n\n- GITHUB_TOKEN is missing\n");
});

test("a token without a valid repository stops before any request and writes no summary", () => {
  // The API address is a closed local port: a request would fail with a different message.
  const result = start([entry], { GITHUB_TOKEN: "synthetic-token", GITHUB_API_URL: "http://127.0.0.1:9", GITHUB_REPOSITORY: "not a repository" });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, "GITHUB_REPOSITORY is missing or malformed\n");
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-token/);
});

test("an import that is not the main module does nothing", async (t) => {
  const summary = path.join(scratch(t), "summary.md");
  // Without a script argument the entry path is empty; a first argument that names no file cannot be resolved.
  const script = `await import(${JSON.stringify(pathToFileURL(entry).href)})`;
  for (const extra of [[], [path.join(path.dirname(summary), "missing-entry.mts")]]) {
    const imported = start(["--input-type=module", "-e", script, ...extra], { GITHUB_STEP_SUMMARY: summary });
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout, "");
    assert.equal(fs.existsSync(summary), false);
  }

  // In this process the main module is the test file.
  const exitCode = process.exitCode;
  await import("./stall-watch-main.mts");
  assert.equal(process.exitCode, exitCode);
});

test("a start through a symbolic link counts as the main module", (t) => {
  const link = path.join(scratch(t), "stall-watch-main.mts");
  try {
    fs.symlinkSync(entry, link, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.skip("this account cannot create symbolic links");
    return;
  }
  const result = start([link], {});
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, "GITHUB_TOKEN is missing\n");
});
