import assert from "node:assert/strict";
import { test } from "node:test";

import { hasTomlStringReference, rewriteExactTomlStringArgs } from "./toml-args.mts";

const OLD = "/opt/kherep/old-bridge.mjs";
const NEW = "/opt/kherep/new-bridge.mts";
const WIN_OLD = "C:\\Kherep\\old-bridge.mjs";
const WIN_NEW = "C:\\Kherep\\new-bridge.mts";

test("hasTomlStringReference finds the target only inside string values", () => {
  assert.equal(hasTomlStringReference(`command = "${OLD}"\n`, OLD), true);
  assert.equal(hasTomlStringReference(`command = '${OLD}'\n`, OLD), true);
  assert.equal(hasTomlStringReference(`command = "node" # ${OLD}\n`, OLD), false);
  assert.equal(hasTomlStringReference(`# ${OLD}\ncommand = "${OLD}"`, OLD), true, "a newline ends the comment");
  assert.equal(hasTomlStringReference(`# ${OLD}\rcommand = "${OLD}"`, OLD), true, "a carriage return ends the comment");
  assert.equal(hasTomlStringReference(`enabled = true\nname = "other"\n`, OLD), false);
  assert.equal(hasTomlStringReference("", OLD), false);
});

test("hasTomlStringReference treats unparseable strings by the target's file name", () => {
  assert.equal(hasTomlStringReference(`a = """\n${OLD}\n"""`, OLD), true, "multiline basic string");
  assert.equal(hasTomlStringReference(`a = '''old-bridge.mjs'''`, OLD), true, "multiline literal string");
  assert.equal(hasTomlStringReference(`a = """other"""`, OLD), false);
  assert.equal(hasTomlStringReference(`a = "\\q old-bridge.mjs"`, OLD), true, "invalid escape keeps only the raw text");
  assert.equal(hasTomlStringReference(`a = "\\q other"`, OLD), false);
  assert.equal(hasTomlStringReference(`a = "old-bridge.mjs`, OLD), true, "unterminated string");
  assert.equal(hasTomlStringReference(`a = """old-bridge.mjs`, OLD), true, "unterminated multiline string");
  assert.equal(hasTomlStringReference(`a = "other`, OLD), false);
  assert.equal(hasTomlStringReference(`a = """x /opt/kherep/"""`, "/opt/kherep/"), true, "a trailing separator keeps the whole target");
});

test("hasTomlStringReference compares Windows targets without case or separator differences", () => {
  assert.equal(hasTomlStringReference(`a = "c:/kherep/OLD-BRIDGE.mjs"`, WIN_OLD), true);
  assert.equal(hasTomlStringReference(`a = '${WIN_OLD}'`, WIN_OLD), true);
  assert.equal(hasTomlStringReference(`a = "${OLD.toUpperCase()}"`, OLD), false, "POSIX targets stay case-sensitive");
});

test("rewriteExactTomlStringArgs replaces standalone args strings and keeps their quoting", () => {
  const config = [
    "[mcp_servers.one]",
    `args = ["--flag", "${OLD}"] # trailing`,
    "[mcp_servers.two]",
    `  args\t=\t[ # ${OLD} ]`,
    `  '${OLD}',`,
    "]",
    "",
  ].join("\n");
  const result = rewriteExactTomlStringArgs(config, OLD, NEW);
  assert.equal(result.migrated, true);
  assert.equal(result.text, config.replace(`"--flag", "${OLD}"`, `"--flag", "${NEW}"`).replace(`'${OLD}',`, `'${NEW}',`));
  assert.ok(result.text.includes(`# ${OLD} ]`), "comments are left alone");
});

test("rewriteExactTomlStringArgs keeps a Windows value's forward slashes", () => {
  const slashed = rewriteExactTomlStringArgs(`args = ["c:/kherep/old-bridge.mjs"]`, WIN_OLD, WIN_NEW);
  assert.deepEqual(slashed, { text: `args = ["C:/Kherep/new-bridge.mts"]`, migrated: true });
  const native = rewriteExactTomlStringArgs(`args = ['${WIN_OLD}']`, WIN_OLD, WIN_NEW);
  assert.deepEqual(native, { text: `args = ['${WIN_NEW}']`, migrated: true });
});

test("rewriteExactTomlStringArgs leaves unrelated or unparseable assignments unchanged", () => {
  for (const config of [
    `args = "${OLD}"\n`,
    `args = ["${OLD}"\n`,
    `args = ["${OLD}]\n`,
    `args = ["other", "\\q"]\n`,
    `command = ["${OLD}"]\n`,
    `args = ["--x"] # ${OLD}\n`,
    `args = [\n# ${OLD}\r]\n`,
  ]) {
    assert.deepEqual(rewriteExactTomlStringArgs(config, OLD, NEW), { text: config, migrated: false }, config);
  }
});

test("rewriteExactTomlStringArgs refuses a retired bridge that is not a standalone string", () => {
  for (const config of [
    `args = ["--bridge=${OLD}"]`,
    `args = [["${OLD}"]]`,
    `args = [{ path = "${OLD}" }]`,
  ]) {
    assert.throws(() => rewriteExactTomlStringArgs(config, OLD, NEW), /^Error: Retired bridge is not a standalone args string$/, config);
  }
  for (const config of [`args = ["""${OLD}"""]`, `args = ["\\q old-bridge.mjs"]`]) {
    assert.throws(() => rewriteExactTomlStringArgs(config, OLD, NEW), /^Error: Unparseable retired bridge string in args array$/, config);
  }
});

test("rewriteExactTomlStringArgs closes braces before counting a later standalone string", () => {
  const config = `args = [{ x = "y" }, "${OLD}"]`;
  assert.deepEqual(rewriteExactTomlStringArgs(config, OLD, NEW), { text: `args = [{ x = "y" }, "${NEW}"]`, migrated: true });
});
