// Issue #1072. The CLI boundary of codex/install.mts, driven through main() with
// every outside effect injected. No test here reaches the real spawnSync, the
// real installer or a real Codex home.
import assert from "node:assert/strict";
import type { SpawnSyncOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { main, type MainDeps } from "./install.mts";

const REPO = path.resolve(import.meta.dirname, "..");
const CREDENTIAL_SCRIPT = path.join(REPO, "bootstrap", "atl-credential.mts");
const SPACE_SCRIPT = path.join(REPO, "bootstrap", "confluence-space.mts");

const ATLASSIAN_WARNING = (problem: string) => `install: WARNING no Atlassian MCP server for Codex: ${problem}.`
  + " Nothing falls back to a personal login. The parity installation above stands.\n";
const OPTED_OUT_NOTE = "install: NOTE KHEREP_INSTALL_ATLASSIAN_TOOLS opts out, so the managed"
  + " mcp_servers.atlassian table and its key file binding were removed.\n";
const OPERATOR_OWN_NOTE = "install: NOTE mcp_servers.atlassian outside the Kherep block is the operator's own"
  + " and stays as it is; the Codex service-account server is not rendered.\n";
const CREDENTIAL_WARNING = "install: WARNING no verified Atlassian service-account credential"
  + " - the Codex broker will not authenticate. The parity installation above stands.\n";
const SPACE_WARNING = "install: WARNING no Confluence knowledge space configured"
  + " - codex-obs will not write. The parity installation above stands.\n";

type Event =
  | { stdout: string }
  | { stderr: string }
  | { command: string; args: string[]; options: SpawnSyncOptions };

interface Outcome {
  status?: string;
  problem?: string;
  throws?: unknown;
  credential?: number | null;
  space?: number | null;
  env?: Record<string, string | undefined>;
}

// One ordered log of every write and spawn. A fake never throws on surprise:
// main() catches whatever its body throws, so a throwing fake would turn into a
// plain "exit 1" that an exit-1 test could mistake for its own path. A surprise
// lands in the log instead, and each test compares the whole log.
function fixture(t: TestContext, outcome: Outcome = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-install-main-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, "codex-home");
  const backupRoot = path.join(root, "backup");
  const receipt = path.join(codexHome, "kherep", "receipt.json");
  const events: Event[] = [];
  const installed: unknown[] = [];
  const statuses = new Map<string, number | null>([
    // A null status (ended by a signal) is a real outcome, not a missing one.
    [CREDENTIAL_SCRIPT, outcome.credential === undefined ? 0 : outcome.credential],
    [SPACE_SCRIPT, outcome.space === undefined ? 0 : outcome.space],
  ]);
  const deps: MainDeps = {
    installFromCli: async (options) => {
      installed.push(options);
      if ("throws" in outcome) throw outcome.throws;
      return {
        codexHome,
        backupRoot,
        targets: { receipt },
        receipt: { atlassianMcp: { status: outcome.status ?? "configured" } },
        atlassianMcpProblem: outcome.problem,
      };
    },
    spawnSync: (command, args, options) => {
      events.push({ command, args, options });
      return { status: statuses.has(args[0]) ? statuses.get(args[0])! : 99 };
    },
    stdout: { write: (text) => events.push({ stdout: text }) },
    stderr: { write: (text) => events.push({ stderr: text }) },
    env: outcome.env ?? {},
  };
  const credentialOut = path.join(codexHome, "kherep", "atl-credential-codex.txt");
  const installedLines: Event = { stdout: [
    "Kherep Codex Maestro parity installed.",
    `Codex home: ${codexHome}`,
    `Backup: ${backupRoot}`,
    `Receipt: ${receipt}`,
    "Restart Codex and run the kherep-maestro-parity skill in a fresh task.",
    "",
  ].join("\n") };
  const credentialSpawn: Event = {
    command: process.execPath,
    args: [CREDENTIAL_SCRIPT, "--runtime", "codex", "--out", credentialOut],
    options: { stdio: "inherit" },
  };
  const spaceSpawn = (credentialFile = credentialOut, publish = false): Event => ({
    command: process.execPath,
    args: [
      SPACE_SCRIPT,
      "--out", path.join(codexHome, "kherep", "confluence.json"),
      "--runtime", "codex",
      "--existing", path.join(codexHome, "orchestra", "confluence.json"),
      ...(publish ? ["--authorize-observation-publishing"] : []),
    ],
    options: { stdio: "inherit", env: { ...deps.env, KHEREP_ATL_CRED_FILE_CODEX: credentialFile } },
  });
  return { deps, events, installed, credentialOut, installedLines, credentialSpawn, spaceSpawn };
}

test("a clean run prints the installed summary, runs both steps in order and exits 0", async (t) => {
  const f = fixture(t, { env: { KHEREP_TEST_MARKER: "kept" } });
  assert.equal(await main([], f.deps), 0);
  assert.deepEqual(f.installed, [{}]);
  assert.deepEqual(f.events, [f.installedLines, f.credentialSpawn, f.spaceSpawn()]);
  // The space step sees the injected environment, not the test process's own.
  assert.deepEqual((f.events[2] as { options: SpawnSyncOptions }).options.env,
    { KHEREP_TEST_MARKER: "kept", KHEREP_ATL_CRED_FILE_CODEX: f.credentialOut });
});

test("an Atlassian MCP problem warns and exits 1, ahead of any receipt status", async (t) => {
  const f = fixture(t, { problem: "no key file", status: "removed" });
  assert.equal(await main([], f.deps), 1);
  assert.deepEqual(f.events, [f.installedLines, { stderr: ATLASSIAN_WARNING("no key file") }, f.credentialSpawn, f.spaceSpawn()]);
});

for (const [status, note] of [["removed", OPTED_OUT_NOTE], ["preserved-existing", OPERATOR_OWN_NOTE]]) {
  test(`an Atlassian MCP status "${status}" adds a note and still exits 0`, async (t) => {
    const f = fixture(t, { status });
    assert.equal(await main([], f.deps), 0);
    assert.deepEqual(f.events, [f.installedLines, { stderr: note }, f.credentialSpawn, f.spaceSpawn()]);
  });
}

test("a failed credential step warns, exits 1 and still runs the space step", async (t) => {
  const f = fixture(t, { credential: 1 });
  assert.equal(await main([], f.deps), 1);
  assert.deepEqual(f.events, [f.installedLines, f.credentialSpawn, { stderr: CREDENTIAL_WARNING }, f.spaceSpawn()]);
});

test("a credential step ended by a signal counts as failed", async (t) => {
  const f = fixture(t, { credential: null });
  assert.equal(await main([], f.deps), 1);
  assert.deepEqual(f.events, [f.installedLines, f.credentialSpawn, { stderr: CREDENTIAL_WARNING }, f.spaceSpawn()]);
});

test("a failed space step warns and exits 1", async (t) => {
  const f = fixture(t, { space: 2 });
  assert.equal(await main([], f.deps), 1);
  assert.deepEqual(f.events, [f.installedLines, f.credentialSpawn, f.spaceSpawn(), { stderr: SPACE_WARNING }]);
});

test("both steps failing name both gaps and exit 1", async (t) => {
  const f = fixture(t, { credential: 1, space: 1 });
  assert.equal(await main([], f.deps), 1);
  assert.deepEqual(f.events,
    [f.installedLines, f.credentialSpawn, { stderr: CREDENTIAL_WARNING }, f.spaceSpawn(), { stderr: SPACE_WARNING }]);
});

test("the publishing flag reaches the installer and the space step, and only when given", async (t) => {
  const f = fixture(t);
  assert.equal(await main(["--authorize-observation-publishing"], f.deps), 0);
  assert.deepEqual(f.installed, [{ authorizeObservationPublishing: true }]);
  assert.deepEqual(f.events, [f.installedLines, f.credentialSpawn, f.spaceSpawn(undefined, true)]);
});

test("a credential file bound in the injected environment reaches the space step, trimmed", async (t) => {
  const bound = path.join(os.tmpdir(), "kherep-bound-credential.txt");
  const f = fixture(t, { env: { KHEREP_ATL_CRED_FILE_CODEX: `  ${bound}  ` } });
  assert.equal(await main([], f.deps), 0);
  // The credential step still writes its own default path; only the space step reads the binding.
  assert.deepEqual(f.events, [f.installedLines, f.credentialSpawn, f.spaceSpawn(bound)]);
});

test("a blank binding falls back to the credential step's own output path", async (t) => {
  const f = fixture(t, { env: { KHEREP_ATL_CRED_FILE_CODEX: "   " } });
  assert.equal(await main([], f.deps), 0);
  assert.deepEqual(f.events, [f.installedLines, f.credentialSpawn, f.spaceSpawn()]);
});

test("an installer error prints its message, runs no step and exits 1", async (t) => {
  const f = fixture(t, { throws: new Error("install-rollback-ownership-conflict: 1 target(s)") });
  assert.equal(await main([], f.deps), 1);
  assert.deepEqual(f.events, [{ stderr: "install-rollback-ownership-conflict: 1 target(s)\n" }]);
});

test("a non-Error throw from the installer is printed as its string form", async (t) => {
  const f = fixture(t, { throws: 42 });
  assert.equal(await main([], f.deps), 1);
  assert.deepEqual(f.events, [{ stderr: "42\n" }]);
});

test("an unknown flag exits 1 before the installer or any step runs", async (t) => {
  const f = fixture(t);
  assert.equal(await main(["--no-such-flag"], f.deps), 1);
  assert.deepEqual(f.installed, []);
  assert.deepEqual(f.events, [{ stderr: "Unexpected or incomplete argument: --no-such-flag\n" }]);
});
