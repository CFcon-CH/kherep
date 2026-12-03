#!/usr/bin/env node
// Issue #1116: hook-syntax.mts at its edges: the warning filter around a stripper that warns
// about other things, the verdicts for link errors without a code, a customization hook that
// lets a checked module link, the Windows spelling of node --check's location, and the CLI
// paths that never reach a verdict. Fixtures live in a mkdtemp directory; the customization
// hook runs only in a child.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

import { checkFailureVerdict, linkFailureVerdict, syntaxVerdict } from "./hook-syntax.mts";

const LIB = path.join(import.meta.dirname, "hook-syntax.mts");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hook-syntax-edges-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
type Stripper = { stripTypeScriptTypes: (code: string) => string };

test("the strip filter passes every other warning through, whatever form its type takes", async (t) => {
  const seen: string[] = [];
  const listener = (warning: Error) => seen.push(`${warning.name}: ${warning.message}`);
  process.on("warning", listener);
  t.after(() => process.off("warning", listener));
  t.mock.method(module as unknown as Stripper, "stripTypeScriptTypes", (code: string) => {
    process.emitWarning("stripTypeScriptTypes is experimental", "ExperimentalWarning");
    process.emitWarning("kherep edge by string", "DeprecationWarning");
    process.emitWarning("kherep edge by option", { type: "ExperimentalWarning" });
    process.emitWarning(Object.assign(new Error("kherep edge by error"), { name: "KherepEdgeWarning" }));
    process.emitWarning("kherep edge without a type");
    return code;
  });
  assert.deepEqual(await syntaxVerdict("hook.mts", "export const x = 1;\n"), { state: "OK" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, ["DeprecationWarning: kherep edge by string", "ExperimentalWarning: kherep edge by option",
    "KherepEdgeWarning: kherep edge by error", "Warning: kherep edge without a type"]);
});

test("a stripper failure without a known code is UNGEPRUEFT, never DEFEKT", async (t) => {
  t.mock.method(module as unknown as Stripper, "stripTypeScriptTypes", () => { throw new Error("broken stripper"); });
  assert.deepEqual(await syntaxVerdict("hook.mts", "export const x = 1;\n"),
    { state: "UNGEPRUEFT", detail: "type stripping failed (no code: broken stripper)" });
});

test("a link failure without a code names the class, or plain error", () => {
  assert.deepEqual(linkFailureVerdict(new TypeError("odd")), { state: "UNGEPRUEFT", detail: "TypeError: odd" });
  assert.deepEqual(linkFailureVerdict(null), { state: "UNGEPRUEFT", detail: "error: null" });
  assert.deepEqual(linkFailureVerdict(Object.assign(new SyntaxError("late"), { code: "ERR_X" })), { state: "UNGEPRUEFT", detail: "ERR_X: late" });
});

test("a customization hook that lets the module link leaves the verdict UNGEPRUEFT", () => {
  const hook = path.join(TMP, "link-probe.mjs");
  // The probe resolves, and its load is short-circuited past Node's default load, the step that
  // validates the import attribute; an empty module then lets the graph link.
  fs.writeFileSync(hook, [
    'import * as m from "node:module";',
    'const stub = "kherep-edge-stub:empty";',
    'm.registerHooks({',
    '  resolve(specifier, context, next) { return specifier.startsWith("kherep-syntax-probe:") ? { url: stub, shortCircuit: true } : next(specifier, context); },',
    '  load(url, context, next) { return url === stub ? { format: "module", source: "", shortCircuit: true } : next(url, context); },',
    '});',
  ].join("\n"));
  const script = `const m = await import(${JSON.stringify(pathToFileURL(LIB).href)});\n`
    + 'console.log(JSON.stringify(await m.syntaxVerdict("hook.mjs", "export const x = 1;\\n")));';
  const run = spawnSync(process.execPath, [`--import=${pathToFileURL(hook).href}`, "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim().split(/\r?\n/).pop() || "{}"),
    { state: "UNGEPRUEFT", detail: "module linked; the probe import did not stop evaluation" });
});

// process.platform reads as `value` until the test ends, then as the real platform again.
const PLATFORM = Object.getOwnPropertyDescriptor(process, "platform")!;
function platformAs(t: { after: (fn: () => void) => void }, value: string): void {
  Object.defineProperty(process, "platform", { ...PLATFORM, value });
  t.after(() => Object.defineProperty(process, "platform", PLATFORM));
}

test("node --check's location matches the file name in any case on Windows only", (t) => {
  const error = { status: 1, signal: null, stderr: "C:\\hooks\\Guard.JS:3\nreturn ;\n^\n\nSyntaxError: Illegal return statement\n" };
  platformAs(t, "linux");
  assert.deepEqual(checkFailureVerdict(error, "guard.js"),
    { state: "DEFEKT", detail: "rejected by node --check: SyntaxError: Illegal return statement (Node named it Guard.JS)" });
  platformAs(t, "win32");
  assert.deepEqual(checkFailureVerdict(error, "guard.js"),
    { state: "DEFEKT", detail: "rejected by node --check: SyntaxError: Illegal return statement" });
});

test("on Windows the node --check child also runs without a NODE_OPTIONS of any spelling", async (t) => {
  const file = path.join(TMP, "top-return.js");
  fs.writeFileSync(file, "return 1;\n");
  platformAs(t, "win32");
  assert.deepEqual(await syntaxVerdict(file, "return 1;\n"), { state: "OK" });
});

test("the CLI: no file is a usage line, an unreadable one says so, and imported it runs nothing", () => {
  const usage = spawnSync(process.execPath, [LIB], { encoding: "utf8" });
  assert.equal(usage.status, 2);
  assert.equal(usage.stdout, "UNGEPRUEFT usage: node hook-syntax.mts <file>\n");
  const dir = spawnSync(process.execPath, [LIB, TMP], { encoding: "utf8" });
  assert.equal(dir.status, 2);
  assert.match(dir.stdout, /^UNGEPRUEFT unreadable \(E[A-Z]+\)\n$/);
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e",
    `await import(${JSON.stringify(pathToFileURL(LIB).href)});`, path.join(TMP, "no-such-entry")], { encoding: "utf8" });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, "");
});
