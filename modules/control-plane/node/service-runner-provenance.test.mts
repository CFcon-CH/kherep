import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { resolveServiceRunnerBinding } from "./service-runner-binding.mts";
import type { ServiceBinding } from "./service-types.mts";

const entry = path.join(import.meta.dirname, "service-runner.mts");

test("an unverified managed runner stops before using its asserted paths", { skip: process.platform !== "win32" && process.platform !== "darwin" }, () => {
  const preload = `
    import { registerHooks } from "node:module";
    const rejected = (message) => ({ shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(message) });
    registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL?.endsWith("/service-runner.mts")) {
          if (specifier === "./config.mts") return rejected(
            'export function nodePaths() { throw new Error("synthetic claimed-path IO reached"); } export function readConfig(){}'
          );
          if (specifier === "./service-runner-binding.mts") return rejected(
            'export async function resolveServiceRunnerBinding(){ throw new Error("installed service runner authority unavailable"); }'
          );
        }
        return next(specifier, context);
      }
    });
  `;
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import",
    `data:text/javascript,${encodeURIComponent(preload)}`, entry,
    "--config-dir", path.resolve("synthetic config claim"), "--service-name", "kherep.synthetic",
    "--workspace", path.resolve("synthetic work claim"),
  ], { encoding: "utf8", timeout: 10_000, windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Z kherep-node service: installed service runner authority unavailable\r?\n$/u);
});

test("runner arguments only assert the readback-selected root and workspace", async () => {
  const binding: ServiceBinding = { platform: "darwin", serviceName: "kherep.synthetic", configRoot: "/configured root é",
    workspace: "/configured work", nodeExecutable: "/test/node",
    source: { root: "/test/source", commit: "a".repeat(40), digest: "b".repeat(64), kind: "pin", verified: true } };
  const selection = { serviceName: binding.serviceName };
  const argv = { ...selection, workspace: binding.workspace, configDir: binding.configRoot };
  assert.equal(await resolveServiceRunnerBinding(argv, async picked => {
    assert.deepEqual(picked, selection);
    return binding;
  }), binding);
  for (const override of [{ configDir: "/decoy root" }, { workspace: "/decoy work" }, { serviceName: "another.synthetic" }]) {
    await assert.rejects(resolveServiceRunnerBinding({ ...argv, ...override }, async () => binding),
      /^Error: installed service runner binding differs from arguments$/u);
  }
});

function syntheticRunner(root: string, modules: Record<string, Record<string, string>>, args: string[]) {
  const preload = `
    import { registerHooks } from "node:module";
    const modules = ${JSON.stringify(modules)};
    globalThis.nativeCalls = [];
    registerHooks({
      resolve(specifier, context, next) {
        const file = context.parentURL?.split("/").at(-1);
        const replacement = modules[file]?.[specifier];
        if (replacement !== undefined) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(replacement) };
        return next(specifier, context);
      }
    });
  `;
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import",
    `data:text/javascript,${encodeURIComponent(preload)}`, ...args], {
    encoding: "utf8", timeout: 10_000, windowsHide: true,
    env: { SystemRoot: "C:\\Windows", NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
      USERPROFILE: root, HOME: root, TEMP: root, TMP: root },
  });
}

test("the default binding reader applies source and environment guards before native startup readback", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-runner-binding-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tempParts = ["AppData", "Local", "Temp"];
  const temp = path.join(root, ...tempParts);
  fs.mkdirSync(temp, { recursive: true });
  const windowsProfile = process.platform === "win32" ? root : "C:\\synthetic runner profile";
  const windowsTemp = path.win32.join(windowsProfile, ...tempParts);
  const binding = pathToFileURL(path.join(import.meta.dirname, "service-runner-binding.mts")).href;
  const forbiddenSpawn = 'export function spawnSync(){ throw new Error("unexpected native spawn"); }';
  for (const mode of ["unverified", "execution environment", "win32", "darwin"] as const) {
    const source = { verified: mode !== "unverified", kind: "pin", root, commit: "a".repeat(40), digest: "b".repeat(64) };
    const platform = mode === "darwin" ? "darwin" : "win32";
    const modules = {
      "service-runner-binding.mts": {
        "./daemon-source.mts": "export const captureRuntimeSourceIdentity = () => (" + JSON.stringify(source) + ");",
        "./service-platform.mts": "export const supportedServicePlatform = () => " + JSON.stringify(platform) + ";",
        "node:os": "export default { userInfo: () => (" + JSON.stringify({
          homedir: platform === "win32" ? windowsProfile : root, uid: 1000, gid: 1000,
        }) + ") };",
        "node:child_process": `
          export function spawnSync(executable, args, options) {
            if (!executable.endsWith("powershell.exe") || !options.env.KHEREP_SERVICE_PAYLOAD) throw new Error("unexpected Windows readback call");
            if (options.env.TEMP !== ${JSON.stringify(windowsTemp)} ||
                options.env.TMP !== ${JSON.stringify(windowsTemp)}) throw new Error("wrong fixture Temp");
            globalThis.nativeCalls.push("task-read");
            return { status: 0, signal: null, stdout: '{"missing":true}', stderr: "" };
          }
        `,
        "./service-platform-mac-native.mts": `
          export function runMacCommand(file, args) {
            if (file !== "/bin/launchctl" || args[0] !== "print") throw new Error("unexpected Mac readback call");
            globalThis.nativeCalls.push(args[1]);
            if (args[1] === "gui/1000") return { status: 0, stdout: "gui/1000 = {\\n}\\n", stderr: "" };
            if (args[1] !== "gui/1000/org.kherep.synthetic") throw new Error("unexpected synthetic agent");
            return { status: 113, stdout: "", stderr: 'Bad request.\\nCould not find service "org.kherep.synthetic" in domain for user gui: 1000\\n' };
          }
        `,
      },
      "service-platform-mac-native.mts": { "node:child_process": forbiddenSpawn },
      "service-windows-invoke.mts": { "node:child_process": forbiddenSpawn },
    };
    if (platform === "win32" && process.platform !== "win32") {
      // Bridge the simulated Win32 path to the real directory owned by this fixture.
      Object.assign(modules["service-runner-binding.mts"], { "node:fs": `
        import { lstatSync as statFixture } from "node:fs";
        export function lstatSync(file) {
          if (file !== ${JSON.stringify(windowsTemp)}) throw new Error("unexpected fixture Temp path");
          return statFixture(${JSON.stringify(temp)});
        }
      ` });
    }
    const script = `
      import assert from "node:assert/strict";
      import { resolveServiceRunnerBinding } from ${JSON.stringify(binding)};
      if (${JSON.stringify(mode)} === "execution environment") process.env.NODE_PATH = "synthetic-unused";
      await assert.rejects(resolveServiceRunnerBinding({
        serviceName: "org.kherep.synthetic", configDir: ${JSON.stringify(root)}, workspace: ${JSON.stringify(root)}
      }), { message: "installed service runner authority unavailable" });
      console.log(JSON.stringify(globalThis.nativeCalls));
    `;
    const result = syntheticRunner(root, modules, ["--input-type=module", "--eval", script]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, mode + ": " + result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout),
      mode === "win32" ? ["task-read"] : mode === "darwin"
        ? ["gui/1000/org.kherep.synthetic", "gui/1000", "gui/1000/org.kherep.synthetic", "gui/1000"] : []);
  }
});

test("the runner CLI reads the bound enrollment and enters its workspace before handing off", {
  skip: process.platform !== "win32" && process.platform !== "darwin",
}, t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "kherep-runner-cli-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configured = path.join(root, "bound config"), workspace = path.join(root, "bound work");
  const decoy = path.join(root, "claimed config"), claimedWork = path.join(root, "claimed work");
  for (const dir of [path.join(configured, "control-plane"), path.join(decoy, "control-plane"), workspace, claimedWork]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const enrollment = { version: 1, nodeId: "018f1111-1111-4111-8111-111111111111", name: "bound synthetic" };
  fs.writeFileSync(path.join(decoy, "control-plane", "node.json"), JSON.stringify({ ...enrollment, name: "claimed synthetic" }));
  const boundConfigFile = path.join(configured, "control-plane", "node.json");
  const args = [entry, "--config-dir", decoy, "--service-name", "org.kherep.synthetic", "--workspace", claimedWork];
  const withBinding = (taskPath?: string) => syntheticRunner(root, { "service-runner.mts": {
    "./service-runner-binding.mts": "export const resolveServiceRunnerBinding = async () => (" + JSON.stringify({
      serviceName: "org.kherep.synthetic", configRoot: configured, workspace, platform: taskPath ? "win32" : "darwin", taskPath,
    }) + ");",
    "./codex-liveness-source.mts": "export function codexLivenessSource() {}",
    "./daemon.mts": `
      export function startDaemon(config, paths, log, now, sender, identity) {
        console.log(JSON.stringify({ name: config.name, config: paths.config, workspace: process.cwd(), identity }));
        return { stop() {}, done: Promise.resolve() };
      }
    `,
  } }, args);

  const missing = withBinding();
  assert.ifError(missing.error);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /Z kherep-node service: managed daemon service is not enrolled\r?\n$/u);

  fs.writeFileSync(boundConfigFile, JSON.stringify(enrollment));
  for (const futureTaskPath of [undefined, "\\Synthetic\\"]) {
    const result = withBinding(futureTaskPath);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), { name: enrollment.name, config: boundConfigFile, workspace,
      identity: { name: "org.kherep.synthetic", platform: futureTaskPath ? "win32" : "darwin",
        ...(futureTaskPath ? { taskPath: futureTaskPath } : {}) } });
  }
});
