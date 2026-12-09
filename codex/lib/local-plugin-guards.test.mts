import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { ownedPluginConfig, registerLocalPlugin } from "./local-plugin.mts";

// Issue #1081. The guards of the local plugin registration the existing tests leave out: an unreadable marketplace
// list, the persisted source metadata forms, the plugin enabled setting and a failed restoration.

const pluginId = "kherep-maestro@kherep";
const desired = path.resolve("fixture", "current", "marketplace");
const previous = path.resolve("fixture", "previous", "marketplace");

function home(t: TestContext, lines: string[] | undefined): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-plugin-guards-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (lines) fs.writeFileSync(path.join(root, "config.toml"), [...lines, ""].join("\n"));
  return root;
}

// A CLI that lists the given answer and records every later call.
function cli(listed: string) {
  const calls: string[][] = [];
  return { calls, runCodex(args: string[]) { calls.push(args); return args[2] === "list" ? listed : ""; } };
}

const stale = JSON.stringify({ marketplaces: [{ name: "kherep", root: previous }] });

test("an unreadable or foreign marketplace list stops before any change", () => {
  for (const listed of ["not json", "null", JSON.stringify({ marketplaces: {} }),
    JSON.stringify({ marketplaces: [{ name: "kherep" }] }), JSON.stringify({ marketplaces: [null] })]) {
    const { calls, runCodex } = cli(listed);
    assert.throws(() => registerLocalPlugin(desired, pluginId, { runCodex }), /^Error: Unexpected Codex marketplace list schema$/);
    assert.equal(calls.length, 1);
  }
  const twice = cli(JSON.stringify({ marketplaces: [{ name: "kherep", root: previous }, { name: "kherep", root: desired }] }));
  assert.throws(() => registerLocalPlugin(desired, pluginId, { runCodex: twice.runCodex }),
    /^Error: Codex returned conflicting owned marketplace bindings$/);
  assert.throws(() => registerLocalPlugin(desired, "other@kherep", { runCodex: twice.runCodex }),
    /^Error: Unsupported local plugin registration$/);
  assert.equal(twice.calls.length, 1);
});

test("a listing that differs only in letter case is the same root on Windows and another root elsewhere", () => {
  const { calls, runCodex } = cli(JSON.stringify({ marketplaces: [{ name: "kherep", root: desired.toUpperCase() }] }));
  if (process.platform === "win32") {
    registerLocalPlugin(desired, pluginId, { runCodex });
    assert.deepEqual(calls, [["plugin", "marketplace", "list", "--json"], ["plugin", "add", pluginId]]);
  } else {
    // A different root is a stale binding, and its source cannot be verified without a Codex home.
    assert.throws(() => registerLocalPlugin(desired, pluginId, { runCodex }),
      /^Error: Codex home is required to verify the owned marketplace source$/);
    assert.equal(calls.length, 1);
  }
});

test("the persisted source of a stale binding must be readable, single, local and the listed root", (t) => {
  const source = JSON.stringify(previous);
  const refusals: Array<[string | undefined, string[] | undefined, RegExp]> = [
    [undefined, undefined, /^Error: Codex home is required to verify the owned marketplace source$/],
    ["home", undefined, /^Error: Unable to read the owned marketplace source metadata$/],
    ["home", ["[marketplaces.other]", "source_type = 'local'"], /^Error: Owned marketplace source metadata is missing or ambiguous$/],
    ["home", ["[marketplaces.kherep]", "source_type = 'local'", "[marketplaces.'kherep']", "source_type = 'local'"],
      /^Error: Owned marketplace source metadata is missing or ambiguous$/],
    ["home", ["[marketplaces.kherep]", "source_type = 'local'", "source_type = 'local'"],
      /^Error: Owned marketplace source metadata is ambiguous$/],
    ["home", ["[marketplaces.kherep]", 'source_type = "lo\\qcal"'], /^Error: Owned marketplace source metadata is unsupported$/],
    ["home", ["[marketplaces.kherep]", "source_type = 'local'"], /^Error: Owned marketplace source metadata does not match the CLI root$/],
    ["home", ["[marketplaces.kherep]", "source_type = 'local'", `source = ${JSON.stringify(desired)}`],
      /^Error: Owned marketplace source metadata does not match the CLI root$/],
  ];
  for (const [kind, lines, message] of refusals) {
    const { calls, runCodex } = cli(stale);
    assert.throws(() => registerLocalPlugin(desired, pluginId, { runCodex, ...(kind ? { codexHome: home(t, lines) } : {}) }), message);
    assert.equal(calls.length, 1);
  }

  // A double-quoted source and an unterminated multiline string after the section are both read correctly.
  const { calls, runCodex } = cli(stale);
  registerLocalPlugin(desired, pluginId, { runCodex, codexHome: home(t, [
    '[marketplaces."kherep"] # owned', 'doc = """inline"""', 'source_type = "local"', `source = ${source} # persisted`, "[other]", 'open = """',
  ]) });
  assert.deepEqual(calls.slice(1), [["plugin", "marketplace", "remove", "kherep", "--json"],
    ["plugin", "marketplace", "add", `./${path.basename(desired)}`, "--json"], ["plugin", "add", pluginId]]);
});

test("a failed restoration reports both the registration and the restoration failure", (t) => {
  const codexHome = home(t, ["[marketplaces.kherep]", "source_type = 'local'", `source = ${JSON.stringify(previous)}`]);
  let removals = 0;
  const error = (() => {
    try {
      registerLocalPlugin(desired, pluginId, { codexHome, runCodex(args) {
        if (args[2] === "list") return stale;
        if (args[1] === "add") throw new Error("fixture plugin failure");
        // The stale binding is removed once; removing the new one during restoration fails.
        if (args[2] === "remove" && removals++ > 0) throw new Error("fixture restore failure");
        return "";
      } });
    } catch (caught) { return caught as AggregateError; }
    return assert.fail("a failed registration was accepted");
  })();
  assert.ok(error instanceof AggregateError);
  assert.equal(error.message, "Local plugin registration and marketplace restoration failed");
  assert.deepEqual(error.errors.map((item: Error) => item.message), ["fixture plugin failure", "fixture restore failure"]);
});

test("the owned plugin table is read once with one boolean enabled setting", () => {
  const table = '[plugins."kherep-maestro@kherep"]';
  assert.deepEqual(ownedPluginConfig(`${table}\nnote = 1\n`), { config: `${table}\nnote = 1\n`, preferredEnabled: true });
  assert.equal(ownedPluginConfig(`${table}\nenabled = false # off\n[next]\nenabled = true\n`).preferredEnabled, false);
  assert.throws(() => ownedPluginConfig(`${table}\nenabled = true\nenabled = false\n`), /^Error: Ambiguous owned plugin enabled setting$/);
  assert.throws(() => ownedPluginConfig(`${table}\nenabled = "yes"\n`), /^Error: Ambiguous owned plugin enabled setting$/);
});

test("the default plugin entry refuses when the Codex executable is absent", (t) => {
  const fixture = home(t, undefined);
  const emptyPath = path.join(fixture, "bin");
  const codexHome = path.join(fixture, "home");
  fs.mkdirSync(emptyPath);
  fs.mkdirSync(codexHome);

  const moduleUrl = new URL("./local-plugin.mts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-", moduleUrl, pluginId], {
    cwd: fixture,
    input: [
      'import assert from "node:assert/strict";',
      "const { registerLocalPlugin } = await import(process.argv[2]);",
      'assert.throws(() => registerLocalPlugin("marketplace", process.argv[3], { codexHome: process.env.CODEX_HOME }),',
      '  { code: "ENOENT", message: /^spawn codex ENOENT: no executable in an absolute PATH directory$/ });',
    ].join("\n"),
    encoding: "utf8",
    timeout: 10_000,
    env: {
      PATH: emptyPath, HOME: codexHome, USERPROFILE: codexHome, CODEX_HOME: codexHome,
      SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
    },
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(fs.readdirSync(fixture).sort(), ["bin", "home"]);
  assert.deepEqual(fs.readdirSync(emptyPath), []);
  assert.deepEqual(fs.readdirSync(codexHome), []);
});
