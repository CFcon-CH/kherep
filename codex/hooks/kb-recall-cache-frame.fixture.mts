import assert from "node:assert/strict";
import childProcess, { type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";
import type { RankingHint, rankingCache } from "./kb-recall-cache.mts";

export async function verifyWindowsCacheFrame(t: TestContext, directory: string,
  store: ReturnType<typeof rankingCache>, hint: RankingHint): Promise<void> {
  await store.write(hint, hint.createdAt);
  assert.ok(fs.existsSync(directory), "the helper creates a protected cache in the extended Windows path");
  const [file] = fs.readdirSync(directory);
  assert.match(file, /^[a-f0-9]{2}\.json$/);

  const launch = childProcess.spawnSync;
  let request: { command: string; args: string[]; options: SpawnSyncOptionsWithStringEncoding } | undefined;
  const spy = t.mock.method(childProcess, "spawnSync",
    (command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => {
      request = { command, args, options };
      const script = args.at(-1);
      assert.ok(script);
      const noAutoload = "$PSModuleAutoLoadingPreference='None'\n";
      return launch(command, [...args.slice(0, -1), noAutoload + script], options);
    });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(store.read(hint.createdAt), hint);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }

  assert.ok(request);
  const { command, args, options } = request;
  const frame = ["read", directory, file].join("\n");
  const encodedFrame = Buffer.from(frame);
  const replacement = Buffer.from("\uFFFD");
  const at = encodedFrame.indexOf(replacement);
  assert.notEqual(at, -1);
  const badUtf8 = Buffer.concat([encodedFrame.subarray(0, at), Buffer.from([0xff]), encodedFrame.subarray(at + replacement.length)]);
  assert.equal(badUtf8.toString("utf8"), frame, "a tolerant decoder would address the existing cache");
  const badRequests: [string, string | Buffer][] = [
    ["legacy JSON", JSON.stringify({ directory, file, create: false })],
    ["wrong mode", ["delete", directory, file].join("\n")],
    ["uppercase mode", ["READ", directory, file].join("\n")],
    ["nonliteral Unicode mode", ["re\u200Dad", directory, file].join("\n")],
    ["missing field", ["read", directory].join("\n")],
    ["additional field", frame + "\nextra"],
    ["trailing separator", frame + "\n"],
    ["carriage return", ["read\r", directory, file].join("\n")],
    ["embedded control", ["read", directory + "\t", file].join("\n")],
    ["invalid filename", ["read", directory, "..\\outside.json"].join("\n")],
    ["overlong path", ["read", directory + "x".repeat(3815), file].join("\n")],
    ["invalid UTF-8", badUtf8],
    ["UTF-8 BOM", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(frame)])],
  ];
  for (const [label, input] of badRequests) {
    const child = launch(command, args, { ...options, input });
    assert.equal(child.error, undefined, label);
    assert.equal(child.status, 1, label);
    assert.equal(child.stdout, "", label);
  }

  assert.equal(String(options.input), frame);
}
