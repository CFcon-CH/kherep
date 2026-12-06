// Issue #1010. THIRD-PARTY-NOTICES.md is the inventory of what this repository
// redistributes, so its tables must describe the bundled trees exactly: the
// manifest beside them, the declared changes and the licence files.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { readOverlay } from "../codex/lib/plugin-source-overlay.mts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const sourceRoot = path.join(repoRoot, "codex", "parity", "plugin-sources");
const notices = fs.readFileSync(path.join(repoRoot, "THIRD-PARTY-NOTICES.md"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(sourceRoot, "manifest.json"), "utf8")) as {
  plugins: { id: string; version: string; path: string; contentSha256: string }[];
};

function section(heading: string): string {
  const start = notices.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, heading);
  const end = notices.indexOf("\n## ", start + 1);
  return notices.slice(start, end < 0 ? undefined : end);
}

// Table rows of a section whose first cell is a plugin id, as plain cell text.
function pluginRows(heading: string): string[][] {
  return section(heading).split("\n").filter((line) => /^\| `[^`]+@[^`]+` \|/.test(line))
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim().replaceAll("`", "")));
}

test("the component table names every bundled plugin with its bundled version", () => {
  assert.deepEqual(pluginRows("Bundled plugin sources").map(([id, version]) => [id, version]),
    manifest.plugins.map((entry) => [entry.id, entry.version]));
  for (const row of pluginRows("Bundled plugin sources")) {
    assert.equal(row.length, 6, row[0]);
    assert.match(row[3], /^(?:[0-9a-f]{12}|v\d+(?:\.\d+)*)$/, row[0]);
  }
});

test("the content pins are the manifest's", () => {
  assert.deepEqual(pluginRows("Content pins"), manifest.plugins.map((entry) => [entry.id, entry.path, entry.contentSha256]));
});

test("every component carries a licence file unless its text is reproduced in the notices", () => {
  for (const entry of manifest.plugins) {
    const present = fs.existsSync(path.join(sourceRoot, entry.path, "LICENSE"));
    assert.equal(present || section("andrej-karpathy-skills licence text").includes(entry.id), true, entry.id);
  }
  for (const file of ["LICENSE-MIT", "NOTICE"]) assert.equal(fs.existsSync(path.join(sourceRoot, "caveman_caveman", file)), true, file);
});

test("every declared change is listed", () => {
  const changes = section("Changes to bundled files");
  for (const [id, overlay] of Object.entries(readOverlay(repoRoot))) {
    assert.ok(changes.includes(`\`${id}\``), id);
    for (const file of [...overlay.exclude ?? [], ...(overlay.replace ?? []).map((change) => change.file)]) {
      assert.ok(changes.includes(`\`${file}\``), file);
    }
  }
});

test("the bundled TOML parser notice matches its vendored provenance and licence", () => {
  const parserPath = "codex/lib/vendor/toml-eslint-parser";
  const provenance = fs.readFileSync(path.join(repoRoot, parserPath, "README.md"), "utf8");
  const licence = fs.readFileSync(path.join(repoRoot, parserPath, "LICENSE"), "utf8");
  const upstream = provenance.match(/\[toml-eslint-parser v\d+\.\d+\.\d+\]\(https:\/\/github\.com\/ota-meshi\/toml-eslint-parser\/tree\/([a-f0-9]{40})\)/);
  const copyright = licence.match(/^Copyright [^\r\n]+/m)?.[0];
  assert.ok(upstream, "the parser provenance pins a version and exact upstream revision");
  assert.match(licence, /^MIT License\r?$/m);
  assert.ok(copyright, "the retained licence identifies the copyright holder");

  const bundled = section("Bundled TOML parser");
  assert.ok(bundled.includes(upstream[0]), "the notice links to the pinned upstream version");
  assert.ok(bundled.includes("`" + upstream[1] + "`"), "the notice states the exact upstream revision");
  assert.ok(bundled.includes(copyright), "the notice names the retained copyright");
  assert.ok(bundled.includes("[MIT licence](" + parserPath + "/LICENSE)"), "the notice links to the retained licence");
});

test("the bundled TOML fixture notice matches its provenance and licence", () => {
  const fixturePath = "codex/lib/fixtures/toml-test-v2.2.0";
  const provenance = fs.readFileSync(path.join(repoRoot, fixturePath, "README.md"), "utf8");
  const licence = fs.readFileSync(path.join(repoRoot, fixturePath, "LICENSE"), "utf8");
  const upstream = provenance.match(/\[toml-test v\d+\.\d+\.\d+\]\(https:\/\/github\.com\/toml-lang\/toml-test\/tree\/([a-f0-9]{40})\)/);
  const copyright = licence.match(/^Copyright [^\r\n]+/m)?.[0];
  assert.ok(upstream, "fixture provenance pins a version and upstream revision");
  assert.match(licence, /^The MIT License \(MIT\)\r?$/m);
  assert.ok(copyright, "the retained licence identifies the copyright holder");

  const bundled = section("Bundled TOML conformance fixtures");
  assert.ok(bundled.includes(upstream[0]));
  assert.ok(bundled.includes("`" + upstream[1] + "`"));
  assert.ok(bundled.includes(copyright));
  assert.ok(bundled.includes("[MIT licence](" + fixturePath + "/LICENSE)"));
});
