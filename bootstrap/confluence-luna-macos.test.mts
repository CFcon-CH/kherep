import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";

import { codexAccessToken } from "../modules/atl-jira-brokers/confluence-codex-auth.mts";
import { MACOS_CODEX_CLANG_ARGS, macosCodexStore } from "../modules/atl-jira-brokers/confluence-codex-macos.mts";
import { MACOS_CODEX_NATIVE } from "../modules/atl-jira-brokers/confluence-codex-macos-native.mts";
import { macosCodexPipe, MACOS_CODEX_ENV } from "../modules/atl-jira-brokers/confluence-codex-macos-pipe.mts";
import { CodexTransportError } from "../modules/atl-jira-brokers/confluence-codex-http.mts";
import { nativeFixture } from "./confluence-luna-macos.fixture.mts";

const copiedState = () => ({
  hostId: "urn:uuid:00000000-0000-4000-8000-000000000001",
  credential: {
    clientId: "oaiapp_synthetic", subject: "synthetic", idToken: "synthetic-id",
    accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
    scope: "chatgpt.tokens.use.direct", expiresAt: 0,
  },
});
const fixedError = () => new CodexTransportError("synthetic native macOS Keychain fixture failed");

function compileFixture(file: string, source: string) {
  const cwd = path.dirname(file);
  const result = spawnSync("/usr/bin/clang", [...MACOS_CODEX_CLANG_ARGS, file], {
    cwd, env: { ...MACOS_CODEX_ENV, TMPDIR: cwd }, input: source,
    stdio: ["pipe", "ignore", "ignore"], timeout: 30_000,
  });
  assert.equal(result.status, 0, "compile synthetic helper with the production Clang flags");
}

test("macOS Terra uses one isolated Keychain and serializes rotation across helper relaunches", {
  skip: process.platform !== "darwin" && "requires native macOS Security.framework",
  timeout: 45_000,
}, async t => {
  const directory = await mkdtemp("/private/tmp/kherep-luna-keychain-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "kherep-terra-keychain-v1");
  const update = "status = SecKeychainItemModifyAttributesAndData";
  assert.equal(MACOS_CODEX_NATIVE.split(update).length, 2, "test barrier precedes the one native update");
  const instrumented = MACOS_CODEX_NATIVE.replace(update, "if (!before_save()) return send_frame('E', NULL, 0);\n    " + update);
  compileFixture(file, "static int before_save(void);\n#define main production_main\n" + instrumented + "\n#undef main\n" + nativeFixture);
  const fixture = macosCodexPipe(file, ["fixture-v1", directory], fixedError);
  let initialized = false;
  try {
    assert.equal((await fixture.ready()).status, "K");
    const password = randomBytes(32);
    const deployment = await fixture.exchange("P", password).finally(() => password.fill(0));
    if (deployment.status === "N" && process.env.GITHUB_ACTIONS !== "true" && process.env.KHEREP_TEST_REQUIRE_MAC_KEYCHAIN !== "1") {
      t.skip("the current macOS session did not allow the disposable Keychain");
      return;
    }
    initialized = true;
    assert.equal(deployment.status, "O", "create the explicitly targeted scratch Keychain");
    const store = macosCodexStore({ file, args: ["scratch-v1", directory] });
    assert.equal(await store.transaction(tx => tx.load()), undefined);
    await store.transaction(tx => tx.save(copiedState()));
    assert.deepEqual(await store.transaction(tx => tx.load()), copiedState(), "same enrolled helper after relaunch");
    const marker = path.join(directory, "connection.lock");
    const first = await lstat(marker, { bigint: true });

    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    let refreshing!: () => void;
    const refreshStarted = new Promise<void>(resolve => { refreshing = resolve; });
    const caller = new AbortController();
    const rotation = codexAccessToken({ store, now: () => 1000, fetch: async (_url, request) => {
      assert.equal(new URLSearchParams(String(request?.body)).get("refresh_token"), "synthetic-refresh");
      refreshing();
      await pause;
      return Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh", token_type: "Bearer", expires_in: 3600 });
    } }, caller.signal);
    let completed = false;
    try {
      await Promise.race([refreshStarted, rotation.then(() => assert.fail("no refresh"))]);
      const then = performance.now();
      await assert.rejects(store.transaction(() => assert.fail("a second process entered the write transaction")), /protected storage is busy/);
      assert.ok(performance.now() - then >= 1750 && performance.now() - then < 5500, "bounded native contention");
      const cancel = new AbortController();
      const interrupted = store.transaction(() => assert.fail("aborted lock wait entered"), cancel.signal);
      cancel.abort(new Error("synthetic lock wait interruption"));
      await assert.rejects(interrupted, /synthetic lock wait interruption/);
      caller.abort(new Error("synthetic caller canceled during refresh"));
      completed = true;
    } finally {
      release();
      if (!completed) await rotation.catch(() => {});
    }
    assert.equal(await rotation, "rotated-access");
    assert.equal(await codexAccessToken({ store, now: () => 1000, fetch: async () => assert.fail("cached rotation lost") }), "rotated-access");
    const rotated = await store.transaction(tx => tx.load()) as ReturnType<typeof copiedState>;
    assert.equal(rotated.credential.refreshToken, "rotated-refresh");

    const parent = fork(path.join(import.meta.dirname, "confluence-luna-macos.fixture.mts"), [file, directory], {
      env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const atWrite = path.join(directory, "at-native-write");
    let reached = false;
    try {
      const until = performance.now() + 6_000;
      while (!await lstat(atWrite).then(() => true, () => false)) {
        assert.ok(performance.now() < until && parent.exitCode === null, "native helper reached the pre-write barrier");
        await wait(10);
      }
      reached = true;
      const exit = once(parent, "exit");
      assert.ok(parent.kill("SIGKILL"));
      await exit;
      await assert.rejects(store.transaction(() => assert.fail("contender entered before the orphaned write")), /protected storage is busy/);
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) {
        const exit = once(parent, "exit");
        parent.kill("SIGKILL");
        await exit;
      }
      if (reached) await writeFile(path.join(directory, "release-native-write"), "", { flag: "wx", mode: 0o600 });
    }
    const saved = await store.transaction(tx => tx.load()) as ReturnType<typeof copiedState>;
    assert.equal(saved.credential.refreshToken, "after-parent-crash", "orphan completed refresh save before releasing the lock");

    const foreign = path.join(directory, "foreign-synthetic-helper");
    compileFixture(foreign, "#define main production_main\n" + MACOS_CODEX_NATIVE + "\n#undef main\n"
      + nativeFixture.replace("static int before_save(void)", "static int __attribute__((unused)) before_save(void)"));
    const untrusted = macosCodexStore({ file: foreign, args: ["scratch-v1", directory] });
    await assert.rejects(untrusted.transaction(tx => tx.load()), /protected macOS storage is unavailable/);
    await assert.rejects(untrusted.transaction(tx => tx.save(copiedState())), /protected macOS storage is unavailable/);
    assert.deepEqual(await store.transaction(tx => tx.load()), saved, "denied foreign helper cannot replace the grant by this adapter");

    assert.equal((await lstat(marker, { bigint: true })).ino, first.ino, "persistent marker survives contention and EOF");
    await unlink(marker);
    await symlink(path.join(directory, "missing-synthetic-marker"), marker);
    await assert.rejects(store.transaction(() => assert.fail("symlink marker was used")), /protected macOS storage is unavailable/);
  } finally {
    try {
      if (initialized) assert.equal((await fixture.exchange("F")).status, "O", "delete scratch Keychain and verify unchanged default and search list");
    } finally {
      await fixture.close();
    }
  }
});
