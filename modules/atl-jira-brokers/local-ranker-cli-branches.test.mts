// The local-ranker tooling's defaults (issue #1028): the terminal check and the
// process environment when nothing is injected, bench on a platform without a
// GPU device, and status for a record of another pin. Every cache home is a
// temp directory; injected fetch, npm and child runs; no network, no model.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { LOCAL_PIN } from "./confluence-local-manifest.mts";
import { approve, bench, status } from "./local-ranker/cli.mts";
import { fakeCache } from "./local-ranker.fixture.mts";

const RUN = { hash_ms: 1, load_ms: 1, model_ms: 1, total_ms: 3, rss_mb: 1 };

test("approve with nothing injected checks this process's terminal and downloads nothing", async (t) => {
  const lines: string[] = [];
  const isTTY = process.stdin.isTTY;
  t.after(() => { process.stdin.isTTY = isTTY; });
  process.stdin.isTTY = false;
  assert.equal(await approve({ log: (line) => lines.push(line) }), 2);
  assert.match(lines.join("\n"), /requires an interactive terminal/);
});

test("approve reads the cache home from this process's environment when none is injected", async (t) => {
  const cache = fakeCache({ approval: false });
  t.after(cache.remove);
  const before = process.env.KHEREP_LOCAL_RANKER_HOME;
  t.after(() => { if (before === undefined) delete process.env.KHEREP_LOCAL_RANKER_HOME; else process.env.KHEREP_LOCAL_RANKER_HOME = before; });
  process.env.KHEREP_LOCAL_RANKER_HOME = cache.home;
  const lines: string[] = [];
  const manifest = { ...cache.manifest, runtime: { ...cache.manifest.runtime, lockSha256: LOCAL_PIN.runtime.lockSha256 } };
  const code = await approve({ platform: "win32", arch: "x64", manifest, interactive: true, ask: async () => "no", log: (line) => lines.push(line),
    fetch: async () => assert.fail("nothing is fetched without the typed word") });
  assert.equal(code, 1);
  assert.ok(lines[0]!.endsWith(`into ${path.resolve(cache.home)}`), lines[0]);
  assert.equal(existsSync(path.join(cache.home, "approval.json")), false);
});

test("bench ends a running worker first, defaults to five runs and reports a CPU-only platform", async (t) => {
  const cache = fakeCache({ bench: false });
  t.after(cache.remove);
  const lines: string[] = [];
  let runs = 0;
  const deps = { env: { KHEREP_LOCAL_RANKER_HOME: cache.home }, platform: "linux", arch: "x64", manifest: cache.manifest, log: (line: string) => lines.push(line),
    stopWorker: async () => true, spawnRun: async () => { runs++; return RUN; } };
  assert.equal(await bench(deps), 0);
  assert.equal(runs, 5);
  assert.equal(lines[0], "stopped the running local ranker worker");
  assert.equal(lines.at(-1), "pin_gate\tno GPU device on this platform (CPU only, explicit search only)");
  lines.length = 0;
  assert.equal(await bench({ ...deps, platform: undefined, arch: undefined, runs: 1, stopWorker: async () => false }), 0, "this host's platform and arch");
  assert.match(lines.at(-1)!, /^pin_gate\t/);
  assert.equal(lines.includes("stopped the running local ranker worker"), false);
});

test("status names a record of another pin, and reads this process's platform when none is injected", async (t) => {
  const cache = fakeCache({ approval: "other", devices: false });
  t.after(cache.remove);
  const lines: string[] = [];
  assert.equal(await status({ env: { KHEREP_LOCAL_RANKER_HOME: cache.home }, manifest: cache.manifest, log: (line) => lines.push(line) }), 0);
  assert.deepEqual(lines.slice(1), ["approval.json\tother pin", "devices.json\tabsent", "bench.json\tcurrent"]);
});
