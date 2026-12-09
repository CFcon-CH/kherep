import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { after, test } from "node:test";

import { initialize, openDatabase, schemaState } from "../kherep/hook-runtime/coordinator-db.mts";
import { awaitInitializationMarker, awaitInitializerClose, cleanup, database, initializationMarkers, runtimeHome,
  startInitializer, stopInitializers, type Home } from "./hook-runtime-fixture.mts";

after(cleanup);

async function verifyRolledBack(home: Home): Promise<void> {
  const { dev, ino } = statSync(home.db, { bigint: true });
  const { conn } = await openDatabase(home.hooks);
  try {
    assert.equal(schemaState(conn), "empty", "the interrupted transaction left no committed schema");
    initialize(conn);
    assert.equal(schemaState(conn), "ready", "a fresh initializer can acquire the database");
  } finally {
    conn.close();
  }
  const after = statSync(home.db, { bigint: true });
  assert.deepEqual([after.dev, after.ino], [dev, ino]);
}

test("initialization contender refuses a ready database before the handshake", { timeout: 20_000 }, async t => {
  const home = runtimeHome();
  (await database(home)).conn.close();
  const original = readFileSync(home.db);
  const init = initializationMarkers(home);
  const contender = startInitializer(home, "init-retry", init);

  try {
    const result = await awaitInitializerClose(contender, t.signal);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Error: contender expected an empty database/);
    assert.equal(existsSync(init.opened), false, "the contender never announced readiness");
    assert.equal(existsSync(init.busy), false, "the refusal did not enter the contention retry");
    assert.deepEqual(readFileSync(home.db), original);
  } finally {
    await stopInitializers([contender]);
  }
});

test("initializer deadline rolls back the uncommitted schema and releases the database", { timeout: 25_000 }, async t => {
  const home = runtimeHome();
  const init = initializationMarkers(home);
  const owner = startInitializer(home, "init-hold", init);

  try {
    await awaitInitializationMarker(init.locked, owner, t.signal);
    const result = await awaitInitializerClose(owner, t.signal);
    assert.equal(result.signal, null, "the owner exited on its own");
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Error: hook runtime: unavailable/);
    assert.equal(existsSync(init.release), false, "the owner received no release marker");
    await verifyRolledBack(home);
  } finally {
    await stopInitializers([owner]);
  }
});

test("an aborted initializer wait cancels and drains its owned process", { timeout: 20_000 }, async t => {
  const home = runtimeHome();
  const init = initializationMarkers(home);
  const owner = startInitializer(home, "init-hold", init);
  try {
    await awaitInitializationMarker(init.locked, owner, t.signal);
    const abort = new AbortController();
    const waiting = assert.rejects(awaitInitializerClose(owner, abort.signal), /initializer wait was aborted/);
    abort.abort();
    await waiting;
    const [result] = await stopInitializers([owner]);
    assert.deepEqual([result.status, result.signal, result.stdout], [1, null, ""]);
    assert.match(result.stderr, /^initializer handshake cancelled$/m);
    assert.ok(existsSync(init.cancelled), "the owned handshake was cancelled");
    await verifyRolledBack(home);
  } finally {
    await stopInitializers([owner]);
  }
});

test("initializer cleanup reports a missing close after process exit and releases its handles", async () => {
  const { promise: closed, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof awaitInitializerClose>>>();
  let releases = 0;
  const init = initializationMarkers(runtimeHome());
  const child = {
    proc: { exitCode: 0, signalCode: null },
    cancellationMarker: init.cancelled,
    done: closed,
    releaseHandlesAfterDeadline: () => { releases++; },
  };

  await assert.rejects(stopInitializers([child], 10), /initializer children did not close before the cleanup deadline/);
  assert.equal(releases, 1);
  assert.equal(existsSync(init.cancelled), false, "an exited child receives no cancellation");
  const terminal = { status: 0, signal: null, stdout: "drained", stderr: "" };
  resolve(terminal);
  assert.deepEqual(await stopInitializers([child]), [terminal]);
  assert.equal(releases, 1, "ordinary close requires no manual handle release");
});
