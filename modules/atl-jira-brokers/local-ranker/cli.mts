#!/usr/bin/env node
// Source checkout only (issue #1028): the consent and host tooling of the
// `local` semantic backend. Run by the operator (or the lead on the operator's
// behalf, with the operator's approval) in a terminal on the host:
//
//   node modules/atl-jira-brokers/local-ranker/cli.mts approve   download the pins, install the runtime
//   node modules/atl-jira-brokers/local-ranker/cli.mts verify    token parity and device probes
//   node modules/atl-jira-brokers/local-ranker/cli.mts bench [--runs 5]
//   node modules/atl-jira-brokers/local-ranker/cli.mts status
//
// `approve` needs an interactive terminal and the typed word, like the Terra
// consent; nothing here is installed into the tools tree.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

import { cacheHome, modelDir, runtimeDir, type ApprovalRecord } from "../confluence-local-cache.mts";
import { gpuDeviceFor, LOCAL_PIN, manifestId, PIN_GATE_MS, runtimeBuilt, type Device, type LocalManifest } from "../confluence-local-manifest.mts";
import { loadRuntime } from "../confluence-local-scorer.mts";
import { stopWorker } from "../confluence-local-client.mts";
import { benchChild, benchHost, spawnRun, type SpawnRun } from "./bench.mts";
import { downloadPinned, installRuntime, urlOf, type FetchLike, type RunNpm } from "./fetch.mts";
import { loadProbe, verifyHost } from "./probe.mts";

const RUNTIME_SOURCE = path.join(import.meta.dirname, "runtime");

export interface CliDeps {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  arch?: string;
  manifest?: LocalManifest;
  log?: (line: string) => void;
  interactive?: boolean;
  ask?: (prompt: string) => Promise<string>;
  fetch?: FetchLike;
  npm?: RunNpm;
  spawnRun?: SpawnRun;
  probeFile?: string;
  stopWorker?: (home: string) => Promise<boolean>;
}

const sha = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex");

async function writeRecord(home: string, name: string, value: unknown): Promise<void> {
  const target = path.join(home, name);
  await writeFile(`${target}.tmp`, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(`${target}.tmp`, target);
}

async function ask(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return await rl.question(prompt); } finally { rl.close(); }
}

export async function approve(deps: CliDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const manifest = deps.manifest ?? LOCAL_PIN;
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  if (!(deps.interactive ?? (process.stdin.isTTY && process.stdout.isTTY))) {
    log("approve requires an interactive terminal; the operator runs it in a terminal on this host. Nothing was downloaded.");
    return 2;
  }
  if (!runtimeBuilt(platform, arch)) {
    log(`the local ranker runtime has no build for ${platform}/${arch}. Nothing was downloaded.`);
    return 2;
  }
  if (await sha(path.join(RUNTIME_SOURCE, "package-lock.json")) !== manifest.runtime.lockSha256) {
    log("the runtime lockfile in this checkout does not match the manifest pin. Nothing was downloaded.");
    return 2;
  }
  const home = cacheHome(deps.env ?? process.env, platform);
  const models = modelDir(home, manifest);
  const runtime = runtimeDir(home, manifest);
  log(`Kherep local ranker: ${manifest.model} (licence ${manifest.license}), FP32, into ${home}`);
  for (const file of manifest.files) log(`  ${urlOf(file)}\n    ${file.size} bytes, sha256 ${file.sha256} -> ${path.join(models, file.name)}`);
  const lock = JSON.parse(readFileSync(path.join(RUNTIME_SOURCE, "package-lock.json"), "utf8")) as { packages: Record<string, { version?: string; license?: string }> };
  const packages = Object.entries(lock.packages).filter(([name]) => name);
  log(`  npm ci --ignore-scripts --omit=dev of ${packages.length} packages from the committed lockfile -> ${runtime}`);
  for (const [name, info] of packages) log(`    ${name.replace(/^node_modules\//, "")}@${info.version} (${info.license ?? "licence UNKNOWN"})`);
  const answer = (await (deps.ask ?? ask)("Type approve to download and install exactly these files: ")).trim();
  if (answer !== "approve") {
    log("Not approved. Nothing was downloaded.");
    return 1;
  }
  try {
    for (const file of manifest.files) log(`${file.name}: ${await downloadPinned(file, models, deps.fetch)}`);
    await installRuntime(RUNTIME_SOURCE, runtime, deps.npm);
  } catch (error) {
    log(`approve failed: ${(error as Error).message}. No approval was written.`);
    return 1;
  }
  const record: ApprovalRecord = { schema: 1, manifest: manifestId(manifest), approvedAt: new Date().toISOString(),
    files: manifest.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
  await writeRecord(home, "approval.json", record);
  log(`approved: ${path.join(home, "approval.json")}. Next: verify, then bench.`);
  return 0;
}

const devicesFor = (platform: string, arch: string): Device[] => [gpuDeviceFor(platform, arch), "cpu" as const].filter((d): d is Device => d !== null);

async function approvedHome(deps: CliDeps): Promise<{ home: string; manifest: LocalManifest } | null> {
  const manifest = deps.manifest ?? LOCAL_PIN;
  const home = cacheHome(deps.env ?? process.env, deps.platform ?? process.platform);
  const record = await readFile(path.join(home, "approval.json"), "utf8").then((t) => JSON.parse(t) as ApprovalRecord, () => null);
  return record?.manifest === manifestId(manifest) ? { home, manifest } : null;
}

export async function verify(deps: CliDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const approved = await approvedHome(deps);
  if (!approved) return (log("the local ranker is not approved for this pin; run approve first."), 2);
  const { home, manifest } = approved;
  // One model per host: a resident worker is ended before this step loads its own.
  if (await (deps.stopWorker ?? stopWorker)(home)) log("stopped the running local ranker worker");
  const probe = loadProbe(deps.probeFile);
  if (!probe.reference) {
    await writeRecord(home, "devices.json", { schema: 1, manifest: manifestId(manifest), reference: "missing", tokens: "missing", devices: {} });
    log("verify: the reference token ids and logits are not committed in local-ranker/probe.json yet; no device is verified.");
    return 1;
  }
  const record = await verifyHost(loadRuntime(runtimeDir(home, manifest)), modelDir(home, manifest),
    devicesFor(deps.platform ?? process.platform, deps.arch ?? process.arch), manifestId(manifest), probe);
  await writeRecord(home, "devices.json", record);
  log(`verify\ttokens=${record.tokens}`);
  for (const [device, verdict] of Object.entries(record.devices)) {
    log(`verify\t${device}\t${verdict.ok ? "ok" : `disabled=${verdict.reason}`}${verdict.maxDelta === undefined ? "" : `\tmax_delta=${verdict.maxDelta.toFixed(5)}`}`);
  }
  return record.tokens === "ok" && Object.values(record.devices).some((v) => v.ok) ? 0 : 1;
}

export async function bench(deps: CliDeps & { runs?: number } = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const approved = await approvedHome(deps);
  if (!approved) return (log("the local ranker is not approved for this pin; run approve first."), 2);
  const { home, manifest } = approved;
  // One model per host: a resident worker is ended before this step loads its own.
  if (await (deps.stopWorker ?? stopWorker)(home)) log("stopped the running local ranker worker");
  const platform = deps.platform ?? process.platform;
  const devices = devicesFor(platform, deps.arch ?? process.arch);
  const record = await benchHost(devices, deps.runs ?? 5, deps.spawnRun ?? spawnRun(runtimeDir(home, manifest), modelDir(home, manifest)),
    manifestId(manifest), log);
  await writeRecord(home, "bench.json", record);
  const gpu = devices.find((device) => device !== "cpu");
  const worst = gpu ? record.devices[gpu]?.worst_ms : undefined;
  log(gpu === undefined ? "pin_gate\tno GPU device on this platform (CPU only, explicit search only)"
    : `pin_gate\t${worst !== undefined && worst <= PIN_GATE_MS ? "pass" : "fail"}\t${gpu} worst_ms=${worst ?? "none"}\tgate_ms=${PIN_GATE_MS}`);
  return 0;
}

export async function status(deps: CliDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const home = cacheHome(deps.env ?? process.env, deps.platform ?? process.platform);
  const id = manifestId(deps.manifest ?? LOCAL_PIN);
  log(`home\t${home}`);
  for (const name of ["approval.json", "devices.json", "bench.json"]) {
    const value = await readFile(path.join(home, name), "utf8").then((t) => JSON.parse(t) as { manifest?: string }, () => null);
    log(`${name}\t${value === null ? "absent" : value.manifest === id ? "current" : "other pin"}`);
  }
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv;
  if (verb === "approve") return approve();
  if (verb === "verify") return verify();
  if (verb === "status") return status();
  if (verb === "bench") return bench({ runs: rest[0] === "--runs" ? Math.max(1, Number(rest[1]) || 5) : 5 });
  if (verb === "bench-child") {
    const [runtime, models, device] = rest as [string, string, Device];
    process.stdout.write(JSON.stringify(await benchChild(runtime, models, device)));
    return 0;
  }
  console.error("Usage: cli.mts approve | verify | bench [--runs N] | status");
  return 2;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2)).catch((error: unknown) => {
    // Class only: an error message can quote file content.
    console.error(`local-ranker failed: ${(error as Error)?.name ?? "Error"}`);
    return 1;
  });
}
