import assert from "node:assert/strict";
import childProcess, { type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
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

  const nonce = "6bf7c7aa-99f7-483c-8e28-18595dd5648b";
  const write = ["write", directory, file].join("\n");
  for (const input of [write, write + "\n" + nonce.toUpperCase(), write + "\n../" + nonce, write + "\n" + nonce + "\n"]) {
    const rejected = launch(command, args, { ...options, input });
    assert.ifError(rejected.error);
    assert.deepEqual([rejected.status, rejected.stdout, rejected.stderr], [1, "", ""]);
  }

  const temporary = path.join(directory, file + "." + nonce);
  const input = write + "\n" + nonce;
  try {
    const opened = launch(command, args, { ...options, input });
    assert.ifError(opened.error);
    assert.deepEqual([opened.status, opened.stdout, opened.stderr], [0, "ok", ""]);
    const empty = fs.lstatSync(temporary, { bigint: true });
    assert.ok(empty.isFile() && empty.nlink === 1n && empty.ino !== 0n);
    assert.equal(empty.size, 0n, "the helper prepares a file without receiving payload");

    const checkOwner = [
      "$ErrorActionPreference = 'Stop'",
      "try {",
      "$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true), $false)",
      "$file = $reader.ReadToEnd()",
      "$user = [Security.Principal.WindowsIdentity]::GetCurrent().User",
      "$acl = [IO.File]::GetAccessControl($file)",
      "$raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)",
      "if ($raw.Owner.Value -ne $user.Value -or !$acl.AreAccessRulesProtected -or $raw.DiscretionaryAcl.Count -ne 1) { exit 1 }",
      "$ace = $raw.DiscretionaryAcl[0]",
      "if ($ace.SecurityIdentifier.Value -ne $user.Value -or $ace.IsCallback -or [int]$ace.AceType -ne 0 -or [int]$ace.AceFlags -ne 0 -or $ace.AccessMask -ne [int][Security.AccessControl.FileSystemRights]::FullControl) { exit 1 }",
      "[Console]::Out.Write('ok')",
      "} catch { exit 1 }",
    ].join("\n");
    const acl = launch(command, [...args.slice(0, -1), checkOwner], { ...options, input: temporary });
    assert.ifError(acl.error);
    assert.deepEqual([acl.status, acl.stdout, acl.stderr], [0, "ok", ""]);

    fs.writeFileSync(temporary, "existing synthetic entry");
    const collision = launch(command, args, { ...options, input });
    assert.ifError(collision.error);
    assert.deepEqual([collision.status, collision.stdout, collision.stderr], [1, "", ""]);
    assert.equal(fs.readFileSync(temporary, "utf8"), "existing synthetic entry");
    const after = fs.lstatSync(temporary, { bigint: true });
    assert.deepEqual([after.dev, after.ino], [empty.dev, empty.ino], "CreateNew leaves the occupied entry intact");
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
