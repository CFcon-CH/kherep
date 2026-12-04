import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import {
  SUPERGATEWAY_VERSION, readToken, resolveSupergatewayEntry, tokenFileStatus, validateEndpoint, validateTlsTrust,
} from "./supergateway-secret-wrapper.mts";

function scratch(t: TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-supergateway-boundaries-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function packageFixture(root: string, bin: unknown) {
  const packageRoot = path.join(root, "supergateway");
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
    name: "supergateway", version: SUPERGATEWAY_VERSION, bin,
  }));
  return packageRoot;
}

test("wrapper refuses oversized or whitespace-delimited credentials and invalid trust inputs", (t) => {
  const root = scratch(t);
  const auth = path.join(root, "auth");
  fs.writeFileSync(auth, "x".repeat(16_384), { mode: 0o600 });
  assert.equal(tokenFileStatus(auth), "ok");
  fs.appendFileSync(auth, "x");
  assert.equal(tokenFileStatus(auth), "invalid");
  assert.throws(() => readToken(auth), { message: "auth file is invalid" });
  fs.writeFileSync(auth, `${"x".repeat(32)} x`);
  assert.throws(() => readToken(auth), { message: "auth token is invalid" });
  assert.throws(() => validateEndpoint("malformed endpoint"), { message: "MCP endpoint is invalid" });
  for (const cert of ["relative-ca.pem", root]) {
    assert.throws(() => validateTlsTrust({ NODE_EXTRA_CA_CERTS: cert }), { message: "operator CA file is invalid" });
  }
  assert.deepEqual(validateTlsTrust({ NODE_EXTRA_CA_CERTS: "" }), { mode: "system" });
});

test("pinned package entry supports string bin and refuses missing or non-file entries", (t) => {
  const root = scratch(t);
  const entry = path.join(packageFixture(root, "gateway.mjs"), "gateway.mjs");
  fs.writeFileSync(entry, "// synthetic entry\n");
  assert.equal(resolveSupergatewayEntry(root), entry);
  for (const [bin, message] of [
    [{ unrelated: "gateway.mjs" }, "supergateway entrypoint is missing"],
    [null, "supergateway entrypoint is missing"],
    [".", "supergateway entrypoint is invalid"],
    ["../outside.mjs", "supergateway entrypoint is invalid"],
    ["directory", "supergateway entrypoint is not a regular file"],
  ] as const) {
    const packageRoot = packageFixture(root, bin);
    if (bin === "directory") fs.mkdirSync(path.join(packageRoot, bin));
    assert.throws(() => resolveSupergatewayEntry(root), { message });
  }
});

test("wrapper hands the pin and auth to a synthetic entrypoint and fails with fixed stderr", (t) => {
  const root = scratch(t);
  const token = "synthetic-token-".repeat(3);
  const auth = path.join(root, "auth");
  const endpoint = "https://service.invalid/mcp";
  const shim = path.join(root, "stub-npm.mjs");
  fs.writeFileSync(auth, token, { mode: 0o600 });
  fs.writeFileSync(shim, `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
childProcess.spawnSync = (command, args) => {
  const windows = process.platform === "win32";
  assert.equal(command, windows ? process.execPath : "npm");
  assert.deepEqual(args.slice(-2), ["root", "-g"]);
  const unavailable = process.env.SYNTHETIC_NPM_UNAVAILABLE === "1";
  return unavailable ? { status: 1, stdout: "" } : { status: 0, stdout: process.env.SYNTHETIC_NPM_ROOT };
};
syncBuiltinESMExports();
`);
  const entry = path.join(packageFixture(root, "gateway.mjs"), "gateway.mjs");
  fs.writeFileSync(entry, `
import assert from "node:assert/strict";
assert.deepEqual(process.argv.slice(2), [
  "--streamableHttp", ${JSON.stringify(endpoint)}, "--header", ${JSON.stringify(`Authorization: Bearer ${token}`)}, "--logLevel", "none",
]);
process.stdout.write("synthetic gateway ran");
`);
  const invoke = (unavailable: boolean) => spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", "--import", pathToFileURL(shim).href,
    path.join(import.meta.dirname, "supergateway-secret-wrapper.mts"),
  ], {
    encoding: "utf8", timeout: 10_000,
    env: {
      KHEREP_MCP_AUTH_FILE: auth, KHEREP_MCP_ENDPOINT: endpoint, SYNTHETIC_NPM_ROOT: root,
      SYNTHETIC_NPM_UNAVAILABLE: unavailable ? "1" : "0",
      SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
    },
  });
  const success = invoke(false);
  assert.ifError(success.error);
  assert.equal(success.stderr, "");
  assert.equal(success.stdout, "synthetic gateway ran");
  assert.equal(success.status, 0);
  const failure = invoke(true);
  assert.ifError(failure.error);
  assert.equal(failure.status, 1);
  assert.equal(failure.stderr, "MCP secret wrapper failed safely\n");
  assert.equal(failure.stdout, "");
});
