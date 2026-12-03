// The twg backend's edges: every payload shape twg may answer with, the
// resolver's defaults and Windows install locations, and the default child
// runner. The child is this Node binary running a synthetic `rovo` script from
// a temp directory, never a real twg. Synthetic data only; no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { itemsFrom, resolveTwg, twgProposals } from "./confluence-semantic-twg.mts";

test("rows are read from data.results, data.items, items or a bare array; anything else is no row", () => {
  const row = { id: "7", title: "Synthetic page" };
  for (const payload of [{ data: { results: [row] } }, { data: { items: [row] } }, { items: [row] }, [row], { data: [row] }]) {
    assert.deepEqual(itemsFrom(payload).map((item) => item.id), ["7"], JSON.stringify(payload));
  }
  for (const payload of [null, undefined, "text", { data: "text" }, { results: {} }]) assert.deepEqual(itemsFrom(payload), []);
});

test("an id comes from the bare digits, a page ARI or a page URL; non-objects and untitled rows are dropped", () => {
  const items = itemsFrom([
    null, 5, "row",
    { id: 41, title: " Numeric id ", text: "from text" },
    { ari: "ari:cloud:confluence:site:page/42", title: "From ARI", snippet: "s" },
    { id: "not-an-id", url: "https://synthetic.example.com/wiki/spaces/K/pages/43?focus=1", title: "From URL" },
    { id: {}, url: "/wiki/x", title: "No id" },
    { id: "44", title: "" },
  ]);
  assert.deepEqual(items, [
    { id: "41", title: "Numeric id", snippet: "from text" },
    { id: "42", title: "From ARI", snippet: "s" },
    { id: "43", title: "From URL", snippet: "" },
    { id: "", title: "No id", snippet: "" },
  ]);
});

test("the resolver defaults to this process's environment, platform, home and file check", (t) => {
  const real = process.execPath;
  assert.equal(resolveTwg({ env: { KHEREP_TWG_BIN: real } }), real, "an absolute existing override wins");
  const before = process.env.KHEREP_TWG_BIN;
  t.after(() => { if (before === undefined) delete process.env.KHEREP_TWG_BIN; else process.env.KHEREP_TWG_BIN = before; });
  process.env.KHEREP_TWG_BIN = real;
  assert.equal(resolveTwg(), real);
  process.env.KHEREP_TWG_BIN = path.join(tmpdir(), `kherep-absent-twg-${process.pid}`);
  assert.throws(() => resolveTwg(), /KHEREP_TWG_BIN is not an absolute path to an existing file/);
});

test("on Windows the install locations follow LOCALAPPDATA and ProgramFiles, else the home and the default drive", () => {
  const seen: string[] = [];
  const lookup = (env: NodeJS.ProcessEnv) => {
    seen.length = 0;
    assert.throws(() => resolveTwg({ env, platform: "win32", homedir: "C:\\Users\\u", exists: (file) => { seen.push(file); return false; } }), /twg not found/);
    return [...seen];
  };
  assert.deepEqual(lookup({}), ["C:\\Users\\u\\AppData\\Local\\Programs\\twg\\bin\\twg.exe", "C:\\Program Files\\twg\\twg.exe"]);
  assert.deepEqual(lookup({ PATH: "C:\\bin", LOCALAPPDATA: "D:\\Local", ProgramFiles: "D:\\Apps" }),
    ["C:\\bin\\twg.exe", "D:\\Local\\Programs\\twg\\bin\\twg.exe", "D:\\Apps\\twg\\twg.exe"]);
});

// A synthetic `rovo` script in a temp working directory: `node rovo search ...`
// runs it, so the default runner, reader and remover are exercised without twg.
const ROVO = `const args = process.argv.slice(2);
const query = args[args.indexOf("--") + 1];
if (query === "quiet failure") process.exit(3);
if (query === "loud failure") { process.stderr.write("synthetic twg refusal"); process.exit(4); }
const out = args[args.indexOf("--output-file") + 1];
require("node:fs").writeFileSync(out, query === "garbled" ? "{" : JSON.stringify({ data: { results: [{ id: "9", title: "Synthetic hit" }] } }));
`;

test("the default runner, reader and remover: a hit, a quiet and a loud failure, an unreadable file", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "kherep-twg-default-"));
  const cwd = process.cwd();
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(path.join(dir, "rovo"), ROVO);
  process.chdir(dir);
  const deps = { cli: process.execPath };
  assert.deepEqual(await twgProposals("synthetic query", 3, deps), { titles: ["Synthetic hit"], items: [{ id: "9", title: "Synthetic hit", snippet: "" }] });
  const quiet = await twgProposals("quiet failure", 3, deps);
  assert.match(quiet.error ?? "", /^semantic search did not run: Command failed/);
  assert.equal((await twgProposals("loud failure", 3, deps)).error, "semantic search did not run: synthetic twg refusal");
  const garbled = await twgProposals("garbled", 3, { ...deps, outFile: path.join(dir, "out.json") });
  assert.match(garbled.error ?? "", /^semantic search wrote no readable result: /);
});

test("a failed cleanup of the result file does not change a readable result", async () => {
  const result = await twgProposals("synthetic query", 25, {
    cli: "/synthetic/twg", exec: async () => ({ stdout: "", stderr: "" }), outFile: "/synthetic/out.json",
    read: async () => JSON.stringify([{ id: "8", title: "Kept" }]), remove: async () => { throw new Error("synthetic busy file"); },
  });
  assert.deepEqual(result.titles, ["Kept"]);
});
