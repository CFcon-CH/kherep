// OP-1137. Jeder relative Modulverweis unter claude/hooks und codex/hooks
// zeigt auf eine Datei, die es gibt - und zwar in der Schreibweise, mit der
// Node sie zur Laufzeit tatsächlich auflöst.
//
// WARUM DIESE DATEI EXISTIERT. Die Hook-Libs wandern nach TypeScript
// (OP-1125). Gemessen unter Node 24: ein CommonJS-Hook darf
// require("./lib/workspace-scope.mts") MIT expliziter Endung, aber ein
// endungsloses require("./lib/workspace-scope") findet eine .mts NICHT
// (MODULE_NOT_FOUND). Ein beim Rename vergessener Konsument fällt deshalb
// nicht beim Typecheck auf und nicht im Build, sondern erst wenn der Hook auf
// einer echten Box startet - dort, wo ein kaputter Hook still ist.
//
// Der Test ist der runtime-unabhängige Durchsetzungspunkt dafür (Golden
// Rule 16): er liest die Verweise statisch aus der Quelle und lädt keinen
// Hook, denn ein geladener Hook wartet auf stdin.
//
// NICHT GESCANNT, mit Grund an der Stelle: _deprecated/ (Friedhof aus Golden
// Rule 1) und die .hook-adapter-* Laufzeitfixtures eines Codex-Tests.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { hookInventory, relativeSpecifiers, wiredFiles } from "../claude/hooks/lib/hook-inventory.mts";

const repo = path.resolve(import.meta.dirname, "..");
const HOOK_ROOTS = ["claude/hooks", "codex/hooks"];
const SKIPPED_DIRS = /^(?:_deprecated|node_modules|\.hook-adapter-)/;
const SOURCE = /\.(?:js|mts)$/;
// require("./x") und require('./x'), plus die ESM-Formen import ... from "./x.mts"
// und import("./x.mts") mit String-Literal. Mit dieser Form lädt
// live-hook-integrity.mts seine eigenen Libs (Issue #279); `typeof import(...)`
// ist ein Typ und wird nie geladen.
const REQUIRE_SPECIFIER = /require\(\s*(["'])(\.[^"']*)\1\s*\)/g;
const IMPORT_SPECIFIER = /\bfrom\s*(["'])(\.[^"']*)\1/g;
const DYNAMIC_SPECIFIER = /(?<!\btypeof\s+)\bimport\s*\(\s*(["'])(\.[^"']*)\1\s*\)/g;

interface Reference {
  file: string;
  specifier: string;
  esm: boolean;
}

function sourceFiles(dir: string, rel: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const childRel = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.test(entry.name)) found.push(...sourceFiles(path.join(dir, entry.name), childRel));
    } else if (entry.isFile() && SOURCE.test(entry.name)) {
      found.push(childRel);
    }
  }
  return found;
}

function referencesIn(rel: string): Reference[] {
  const text = fs.readFileSync(path.join(repo, rel), "utf8");
  const found: Reference[] = [];
  for (const [pattern, esm] of [[REQUIRE_SPECIFIER, false], [IMPORT_SPECIFIER, true], [DYNAMIC_SPECIFIER, true]] as const) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) found.push({ file: rel, specifier: match[2], esm });
  }
  return found;
}

const references = HOOK_ROOTS
  .flatMap((root) => sourceFiles(path.join(repo, root), root))
  .flatMap(referencesIn);

// Ein Verweis wird relativ zur verweisenden Datei aufgelöst, nicht zur
// Repo-Wurzel. Beide Prüfungen unten brauchen genau diesen Pfad.
function targetOf(reference: Reference): string {
  return path.resolve(repo, path.dirname(reference.file), reference.specifier);
}

// Die Auflösung wird nicht geraten, sondern nachgebaut: CommonJS ohne Endung
// probiert .js und .json und /index.js, ESM und jede explizite Endung nehmen
// den Pfad wie er dasteht.
function resolves(reference: Reference): boolean {
  const target = targetOf(reference);
  if (reference.esm || /\.(?:js|json|mts|mjs|cjs)$/.test(reference.specifier)) return fs.existsSync(target);
  return [`${target}.js`, `${target}.json`, path.join(target, "index.js")].some((candidate) => fs.existsSync(candidate));
}

test("jeder relative Hook-Verweis löst auf eine vorhandene Datei auf", () => {
  assert.ok(references.length > 20,
    `nur ${references.length} relative Verweise gefunden - die Form hat sich geändert und dieser Test misst nichts mehr`);
  const broken = references
    .filter((reference) => !resolves(reference))
    .map((reference) => `${reference.file} -> ${reference.specifier}`)
    .sort();
  assert.deepEqual(broken, [], `Verweis ohne Datei:\n  ${broken.join("\n  ")}`);
});

test("kein endungsloses require zeigt auf eine migrierte .mts: Node löst das nicht auf", () => {
  const stale = references
    .filter((reference) => !reference.esm && !/\.[a-z]+$/.test(reference.specifier))
    .filter((reference) => fs.existsSync(`${targetOf(reference)}.mts`))
    .map((reference) => `${reference.file} -> ${reference.specifier} (".mts" ergänzen)`)
    .sort();
  assert.deepEqual(stale, [],
    `endungsloses require auf eine TypeScript-Datei, zur Laufzeit MODULE_NOT_FOUND:\n  ${stale.join("\n  ")}`);
});

// codex/hooks/privacy-boundary-policy.mts lädt die Policy-Libs über
// require(path.join(libRoot, "<name>")): der Pfad steht erst zur Laufzeit fest,
// der Dateiname aber im Quelltext. Genau dieser Name fällt beim Rename durch.
test("der Codex-Privacy-Guard benennt Lib-Dateien, die in claude/hooks/lib liegen", () => {
  const guard = path.join("codex", "hooks", "privacy-boundary-policy.mts");
  const text = fs.readFileSync(path.join(repo, guard), "utf8");
  for (const entry of ["privacy-boundary-guard.mts", "kb-recall.mts"]) {
    const consumer = fs.readFileSync(path.join(repo, "codex", "hooks", entry), "utf8");
    assert.match(consumer, /import \{ evaluate \} from "\.\/privacy-boundary-policy\.mts"/);
  }
  const named = [...text.matchAll(/path\.join\(\s*libRoot\s*,\s*(["'])([^"']+)\1\s*\)/g)].map((m) => m[2]);
  assert.ok(named.length > 0, `${guard} lädt die Libs nicht mehr über path.join(libRoot, ...) - Test nachziehen`);
  const libDir = path.join(repo, "claude", "hooks", "lib");
  const missing = named
    .filter((name) => ![name, `${name}.js`].some((candidate) => fs.existsSync(path.join(libDir, candidate))))
    .sort();
  assert.deepEqual(missing, [], `benannt, aber nicht in claude/hooks/lib: ${JSON.stringify(missing)}`);
});

// Issue #507, Teil 3. Der Codex-Hook-Adapter lädt lib/guard-recheck.mts über einen
// berechneten Pfad (es gibt kein codex/hooks/lib); der Dateiname steht im Quelltext.
// Issue #507, Teil 4: der Shell-Dispatcher lädt sie ebenso.
test("der Codex-Hook-Adapter und der Shell-Dispatcher benennen Lib-Dateien, die in claude/hooks/lib liegen", () => {
  for (const adapter of [path.join("codex", "hooks", "hook-adapter.mts"), path.join("codex", "hooks", "shell-checks.mts")]) {
    const text = fs.readFileSync(path.join(repo, adapter), "utf8");
    const named = [...text.matchAll(/"lib",\s*(["'])([^"']+\.mts)\1/g)].map((m) => m[2]);
    assert.ok(named.includes("guard-recheck.mts"), `${adapter} benennt lib/guard-recheck.mts nicht mehr - Test nachziehen`);
    const missing = named.filter((name) => !fs.existsSync(path.join(repo, "claude", "hooks", "lib", name))).sort();
    assert.deepEqual(missing, [], `benannt, aber nicht in claude/hooks/lib: ${JSON.stringify(missing)}`);
  }
});

// Issue #273. live-hook-integrity misst zur Laufzeit die Importhülle der
// verdrahteten Hooks mit lib/hook-inventory.mts. Dieselben Funktionen zeigen
// hier, dass die Installation jede Datei dieser Hülle mitliefert: ein gesundes
// Repo, dessen files.txt eine Lib vergisst, erzeugt genau den Live-Zustand, den
// der Hook sonst erst beim Sessionstart findet.
const TEST_HOME = "/kherep-test-home/.claude";

function wiredInventory() {
  const template = fs.readFileSync(path.join(repo, "claude", "settings.user.json"), "utf8")
    .replaceAll("__KHEREP_CLAUDE_HOME__", TEST_HOME);
  const { files } = wiredFiles(TEST_HOME, (name) => {
    if (name === "settings.user.json") return template;
    throw Object.assign(new Error(`${name} gibt es im Repo nicht`), { code: "ENOENT" });
  });
  return hookInventory(files, `${TEST_HOME}/hooks`, (_file, rel) => {
    const source = path.join(repo, "claude", "hooks", rel);
    return fs.existsSync(source) ? fs.readFileSync(source, "utf8") : null;
  });
}

test("die Importhülle jedes verdrahteten Hooks steht in files.txt", () => {
  const inventory = wiredInventory();
  assert.ok(inventory.filter((entry) => !entry.wired).length > 5,
    "kaum Importe gefunden - die Verdrahtung oder die Importform hat sich geändert und dieser Test misst nichts mehr");
  const manifest = new Set(fs.readFileSync(path.join(repo, "bootstrap", "manifest", "files.txt"), "utf8")
    .split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  const missing = inventory
    .filter((entry) => !manifest.has(`hooks/${entry.rel}`))
    .map((entry) => `hooks/${entry.rel} (${entry.wired ? "verdrahtet" : `importiert von ${entry.importedBy.join(", ")}`})`)
    .sort();
  assert.deepEqual(missing, [], `zur Laufzeit geladen, aber nicht installiert:\n  ${missing.join("\n  ")}`);
});

// Beide Erkennungen müssen übereinstimmen: was der Scan oben als ESM-Verweis
// einer Hook-Quelle sieht, sieht auch der Laufzeit-Scan, es sei denn, es ist ein
// reiner Typ-Import, den Node nie auflöst.
test("der Laufzeit-Scan sieht jeden relativen Import der Claude-Hooks außer reinen Typ-Importen", () => {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const missed = references
    .filter((reference) => reference.esm && reference.file.startsWith("claude/hooks/") && !reference.file.endsWith(".test.mts"))
    .filter((reference) => {
      const text = fs.readFileSync(path.join(repo, reference.file), "utf8");
      const typeOnly = new RegExp(`\\bimport\\s+type\\b[^;]*?\\bfrom\\s*["']${escape(reference.specifier)}["']`);
      return !relativeSpecifiers(text).includes(reference.specifier) && !typeOnly.test(text);
    })
    .map((reference) => `${reference.file} -> ${reference.specifier}`)
    .sort();
  assert.deepEqual(missed, [], `vom Laufzeit-Scan übersehen:\n  ${missed.join("\n  ")}`);
});
