import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseServiceCommand, runService, safeServiceFailure, serviceErrorLine } from "./service-cli.mts";
import { serviceRoot } from "./service-records.mts";
import { activateManagedService } from "./service-transaction.mts";
import { seedManaged, setup } from "./service-transaction-fixture.mts";
import type { ServiceAdapter } from "./service-types.mts";

const absolute = (name: string) => path.resolve("synthetic-service-cli", name);
const usage = /usage:\n {2}kherep-node service install/;

test("an unknown or missing service action and a misplaced --confirm print the service usage", () => {
  assert.throws(() => parseServiceCommand([]), usage);
  assert.throws(() => parseServiceCommand(["start"]), usage);
  assert.throws(() => parseServiceCommand(["status", "--unknown"]), usage);
  assert.throws(() => parseServiceCommand(["upgrade", "--confirm"]), usage);
  assert.throws(() => parseServiceCommand(["recover", "--confirm", "--confirm"]), usage);
  assert.throws(() => parseServiceCommand(["recover", "--source", absolute("pin")]), usage);
  assert.deepEqual(parseServiceCommand(["recover"]), { action: "recover", confirm: false });
  assert.deepEqual(parseServiceCommand(["recover", "--confirm"]), { action: "recover", confirm: true });
});

test("install and upgrade refuse a relative source; upgrade and rollback accept their bare forms", () => {
  assert.throws(() => parseServiceCommand(["install", "--workspace", absolute("work"), "--source", "relative"]), /--source must be absolute/);
  assert.throws(() => parseServiceCommand(["install", "--workspace", "relative"]), /absolute --workspace/);
  assert.deepEqual(parseServiceCommand(["install", "--workspace", absolute("work")]),
    { action: "install", workspace: absolute("work"), adopt: false, explicitServiceName: false });
  assert.throws(() => parseServiceCommand(["upgrade", "--source", "relative"]), /--source must be absolute/);
  assert.deepEqual(parseServiceCommand(["upgrade"]), { action: "upgrade" });
  for (const extra of [["--workspace", absolute("work")], ["--source", absolute("pin")], ["--service-name", "Node"],
    ["--task-path", "\\Kherep\\"], ["--adopt"]]) {
    assert.throws(() => parseServiceCommand(["rollback", ...extra]), usage, extra.join(" "));
    assert.throws(() => parseServiceCommand(["status", ...extra]), usage, extra.join(" "));
  }
  for (const extra of [["--service-name", "Node"], ["--task-path", "\\Kherep\\"], ["--adopt"]]) {
    assert.throws(() => parseServiceCommand(["upgrade", ...extra]), usage, extra.join(" "));
  }
});

test("rollback --recover takes exactly one backup and one absolute source and nothing else", () => {
  const source = absolute("candidate");
  assert.deepEqual(parseServiceCommand(["rollback", "--recover", "--backup", "b-1", "--source", source]),
    { action: "rollback", recover: true, backup: "b-1", source });
  assert.deepEqual(parseServiceCommand(["rollback", "--recover", `--backup=b-1`, `--source=${source}`]),
    { action: "rollback", recover: true, backup: "b-1", source });
  const refused: string[][] = [
    ["install", "--recover", "--backup", "b-1", "--source", source, "--workspace", absolute("work")],
    ["rollback", "--backup", "b-1", "--source", source],
    ["rollback", "--recover", "--source", source],
    ["rollback", "--recover", "--backup", "", "--source", source],
    ["rollback", "--recover", "--backup", "b-1"],
    ["rollback", "--recover", "--backup", "b-1", "--source", "relative"],
    ["rollback", "--recover", "--backup", "b-1", "--source", source, "--service-name", "Node"],
    ["rollback", "--recover", "--backup", "b-1", "--source", source, "--task-path", "\\Kherep\\"],
    ["rollback", "--recover", "--backup", "b-1", "--source", source, "--adopt"],
    ["rollback", "--recover", "--recover", "--backup", "b-1", "--source", source],
    ["rollback", "--recover", "--backup", "b-0", "--backup", "b-1", "--source", source],
    ["rollback", "--recover", "--backup", "b-1", "--source", source, `--source=${source}`],
  ];
  for (const argv of refused) assert.throws(() => parseServiceCommand(argv), usage, argv.join(" "));
});

test("the error line prints a service failure as fixed JSON and any other value by its message", () => {
  assert.equal(safeServiceFailure(null), null);
  assert.equal(safeServiceFailure("SERVICE_ACTIVATION_FAILED"), null);
  assert.equal(safeServiceFailure({ code: "SERVICE_RECOVER_FAILED", recovery: "partial" }), null);
  const failure = Object.assign(new Error("private native detail"), { code: "SERVICE_RECOVER_FAILED", recovery: "restored" });
  assert.equal(serviceErrorLine(failure), JSON.stringify({ ok: false, code: "SERVICE_RECOVER_FAILED", recovery: "restored" }));
  assert.equal(serviceErrorLine("synthetic text"), "kherep-node: synthetic text");
  assert.equal(serviceErrorLine(null), "kherep-node: null");
  const dropped = Object.assign(new Error("plain"), { native: { call: "task-read", outcome: "exit", elapsedMs: -1, timeoutMs: 1 } });
  assert.equal(serviceErrorLine(dropped), "kherep-node: plain");
});

test("mutating actions require an enrolled node and a receipt before any adapter is chosen", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-service-cli-edges-"));
  const previous = process.env.KHEREP_CONFIG_DIR;
  process.env.KHEREP_CONFIG_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.KHEREP_CONFIG_DIR;
    else process.env.KHEREP_CONFIG_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const unused = () => { throw new Error("no adapter may be chosen"); };
  // No root dependency: the default config root is the one KHEREP_CONFIG_DIR selects.
  await assert.rejects(runService(["rollback"], { adapterFor: unused, readReceipt: () => null }), /requires an enrolled node/);
  const control = path.join(root, "control-plane");
  fs.mkdirSync(control);
  fs.writeFileSync(path.join(control, "node.json"), JSON.stringify({ version: 1, nodeId: crypto.randomUUID() }));
  for (const action of ["rollback", "upgrade", "recover"]) {
    await assert.rejects(runService([action], { root, adapterFor: unused, readReceipt: () => null }), /receipt is missing/, action);
  }
  const notDirectory = path.join(root, "workspace-file");
  fs.writeFileSync(notDirectory, "");
  await assert.rejects(runService(["install", "--workspace", notDirectory], { root, adapterFor: unused }), /workspace is not a directory/);
  await assert.rejects(runService(["install", "--workspace", path.join(root, "absent")], { root, adapterFor: unused }),
    /workspace is not a directory/);
});

// #838 A4: the last-failure record is display only, so a failed removal after a success keeps the success.
test("a successful rollback whose last-failure record cannot be removed still succeeds", async t => {
  const h = setup(t);
  seedManaged(h);
  await activateManagedService({ mode: "upgrade", binding: h.candidate }, h.deps);
  fs.writeFileSync(h.paths.config, JSON.stringify({ version: 1, nodeId: crypto.randomUUID() }));
  const blocked = path.join(serviceRoot(h.paths), "last-failure.json");
  fs.mkdirSync(path.join(blocked, "occupied"), { recursive: true });
  const { paths: _paths, adapter: _adapter, ...lifecycle } = h.deps;
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (value: unknown) => { lines.push(String(value)); });
  try {
    assert.equal(await runService(["rollback"], { root: path.dirname(h.paths.dir),
      adapterFor: () => h.adapter as unknown as ServiceAdapter, lifecycle }), 0);
  } finally { log.mock.restore(); }
  const report = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
  assert.equal(report.ok, true);
  assert.equal(report.action, "rollback");
  assert.equal(fs.statSync(blocked).isDirectory(), true, "the unremovable record stays where it was");
});
