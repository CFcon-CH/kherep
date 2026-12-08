import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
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
