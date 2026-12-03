import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { McpCredentialBody } from "../protocol-mcp.mts";
import { isPrivateWindowsAcl, readPrivateMcpCredential, writePrivateWindowsMcpCredential } from "./mcp-credential-file.mts";
import { OWN_SID, fakePowerShell, success, type PowerShellCall } from "./mcp-credential-fixture.mts";

const BODY: Extract<McpCredentialBody, { ok: true }> = {
  requestId: "40000000-0000-4000-8000-000000000001", ok: true, token: `synthetic-${"e".repeat(43)}`, version: 1,
};
const UNSAFE = { ok: false, code: "remote_mcp_credential_unsafe" };
const UNREADABLE = { ok: false, code: "remote_mcp_credential_unreadable" };
const env = (): NodeJS.ProcessEnv => ({ SystemRoot: "C:\\Windows" });
type Spawn = (command: string, args: string[], options: PowerShellCall["options"]) => ReturnType<typeof success>;

function credential(t: test.TestContext, bytes = `${JSON.stringify(BODY)}\n`) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-mcp-credential-edges-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "credential.json");
  fs.writeFileSync(file, bytes);
  return { root, file };
}

// A fixed current uid for the POSIX branch on every host (Windows has no process.getuid).
function uid(t: test.TestContext, value: number): void {
  const original = process.getuid;
  process.getuid = () => value;
  t.after(() => { process.getuid = original; });
}

type StatEdit = { mode?: number; uid?: number; size?: number; ino?: number; file?: boolean };
const edited = (stat: fs.Stats, edit: StatEdit): fs.Stats => Object.assign(Object.create(stat) as fs.Stats, {
  mode: edit.mode === undefined ? stat.mode : (stat.mode & ~0o777) | edit.mode, uid: edit.uid ?? stat.uid,
  size: edit.size ?? stat.size, ino: edit.ino ?? stat.ino, ...(edit.file === false ? { isFile: () => false } : {}),
});

// Measured POSIX ownership and permissions, set through the stat seams so the test is the same on every host.
// Each call first restores the test's previous stat mocks, so every mock wraps the real function and
// the automatic restore at the end of the test leaves the real functions in place.
const statMocks = new Map<test.TestContext, Array<{ mock: { restore(): void } }>>();
function stats(t: test.TestContext, file: string, before: StatEdit, opened: StatEdit = before): void {
  for (const previous of statMocks.get(t) ?? []) previous.mock.restore();
  const lstat = fs.lstatSync, fstat = fs.fstatSync;
  statMocks.set(t, [t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
    const stat = Reflect.apply(lstat, fs, args) as fs.Stats;
    return String(args[0]) === file ? edited(stat, before) : stat;
  }), t.mock.method(fs, "fstatSync", (...args: Parameters<typeof fs.fstatSync>) => edited(Reflect.apply(fstat, fs, args) as fs.Stats, opened))]);
}

test("the Windows ACL decision refuses malformed shapes, foreign owners and foreign or unreadable grants", () => {
  const own = { sid: OWN_SID, allow: true, rights: 1 };
  for (const value of [null, [], "acl", { owner: OWN_SID, rules: [] }, { user: OWN_SID, rules: [] }, { user: OWN_SID, owner: OWN_SID },
    { user: OWN_SID, owner: OWN_SID, rules: Array.from({ length: 33 }, () => own) },
    { user: OWN_SID, owner: OWN_SID, rules: [null] }, { user: OWN_SID, owner: OWN_SID, rules: [{ ...own, sid: 1 }] },
    { user: OWN_SID, owner: OWN_SID, rules: [{ ...own, allow: "yes" }] }, { user: OWN_SID, owner: OWN_SID, rules: [{ ...own, rights: 1.5 }] },
    { user: OWN_SID, owner: "S-1-5-21-2000", rules: [own] }, { user: OWN_SID, owner: OWN_SID, rules: [{ ...own, rights: 2 }] },
    { user: OWN_SID, owner: OWN_SID, rules: [own, { sid: "S-1-1-0", allow: true, rights: 1 }] }]) {
    assert.equal(isPrivateWindowsAcl(value), false, JSON.stringify(value));
  }
  assert.equal(isPrivateWindowsAcl({ user: OWN_SID, owner: OWN_SID,
    rules: [{ sid: "S-1-1-0", allow: false, rights: 1 }, { sid: "S-1-5-18", allow: true, rights: 0 }, own] }), true);
});

test("an unconfigured or failing ACL helper is unreadable, never private", t => {
  const { file } = credential(t);
  const fake = fakePowerShell();
  for (const source of [{}, { SystemRoot: "relative" }, { WINDIR: "Windows" }]) {
    assert.deepEqual(readPrivateMcpCredential(file, "win32", { env: source, spawn: fake.spawn }), UNREADABLE);
  }
  assert.equal(fake.calls.length, 0, "no helper starts without an absolute system root");
  assert.equal(readPrivateMcpCredential(file, "win32", { env: { WINDIR: "C:\\Windows" }, spawn: fake.spawn }).ok, true);
  const results: Spawn[] = [
    () => { throw new Error("spawn failed"); },
    () => ({ ...success("{}"), error: new Error("late") as unknown as undefined }),
    () => ({ ...success("{}"), signal: "SIGKILL" as unknown as null }),
    () => success(""), () => success("not json"), () => success(JSON.stringify({ user: OWN_SID })),
  ];
  for (const spawn of results) assert.deepEqual(readPrivateMcpCredential(file, "win32", { env: env(), spawn }), UNREADABLE);
});

test("the POSIX read requires a private regular file owned by the current user", t => {
  uid(t, 4242);
  const { root, file } = credential(t);
  assert.deepEqual(readPrivateMcpCredential(root, "linux"), UNSAFE, "a directory");
  stats(t, file, { mode: 0o600, uid: 4242 });
  assert.deepEqual(readPrivateMcpCredential(file, "linux"), { ok: true, credential: BODY });
  stats(t, file, { mode: 0o640, uid: 4242 });
  assert.deepEqual(readPrivateMcpCredential(file, "linux"), UNSAFE);
  stats(t, file, { mode: 0o600, uid: 1 });
  assert.deepEqual(readPrivateMcpCredential(file, "linux"), UNSAFE);
  stats(t, file, { mode: 0o600, uid: 4242 }, { mode: 0o604, uid: 4242 });
  assert.deepEqual(readPrivateMcpCredential(file, "linux"), UNSAFE, "permissions broadened after the check");
  stats(t, file, { mode: 0o600, uid: 4242 }, { mode: 0o600, uid: 7 });
  assert.deepEqual(readPrivateMcpCredential(file, "linux"), UNSAFE, "owner changed after the check");
});

test("the opened descriptor must be the checked, bounded regular file", t => {
  uid(t, 4242);
  const { file } = credential(t);
  for (const opened of [{ file: false }, { ino: 1 }, { size: 4097 }] as StatEdit[]) {
    stats(t, file, { mode: 0o600, uid: 4242 }, { mode: 0o600, uid: 4242, ...opened });
    assert.deepEqual(readPrivateMcpCredential(file, "linux"), UNSAFE, JSON.stringify(opened));
  }
});

test("lstat and open failures map to fixed codes", t => {
  uid(t, 4242);
  const { file } = credential(t);
  const fail = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
  const lstat = t.mock.method(fs, "lstatSync", fail("EACCES"));
  assert.deepEqual(readPrivateMcpCredential(file, "linux"), UNREADABLE);
  lstat.mock.restore();
  stats(t, file, { mode: 0o600, uid: 4242 });
  const open = t.mock.method(fs, "openSync", fail("ELOOP"));
  assert.deepEqual(readPrivateMcpCredential(file, "linux"), UNSAFE);
  open.mock.mockImplementation(fail("EACCES"));
  assert.deepEqual(readPrivateMcpCredential(file, "linux"), UNREADABLE);
});

test("credential bytes must be JSON of a successful credential body", t => {
  uid(t, 4242);
  for (const bytes of ["{", JSON.stringify({ ...BODY, ok: false }), "[]"]) {
    const { file } = credential(t, bytes);
    stats(t, file, { mode: 0o600, uid: 4242 });
    assert.deepEqual(readPrivateMcpCredential(file, "linux"), { ok: false, code: "remote_mcp_credential_invalid" }, bytes);
  }
});

test("the Windows writer refuses a failed body, a missing helper and a wrong-sized temporary file", t => {
  const { file } = credential(t, "older");
  assert.throws(() => writePrivateWindowsMcpCredential(file, { ...BODY, ok: false } as unknown as typeof BODY, { env: env() }),
    /remote_mcp_credential_unreadable/);
  assert.throws(() => writePrivateWindowsMcpCredential(file, BODY, { env: {}, spawn: fakePowerShell().spawn }),
    /remote_mcp_credential_unreadable/);
  const short: Spawn = (_command, _args, options) => {
    fs.writeFileSync(options.env?.KHEREP_MCP_CREDENTIAL_TEMP ?? "", "{}", { flag: "wx" });
    return success();
  };
  assert.throws(() => writePrivateWindowsMcpCredential(file, BODY, { env: env(), spawn: short }), /remote_mcp_credential_unsafe/);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["credential.json"]);
  assert.equal(fs.readFileSync(file, "utf8"), "older");
});

test("an unreadable re-check or an unexpected error after publication removes the credential with a fixed error", t => {
  const { file } = credential(t, "older");
  const fake = fakePowerShell();
  const failedCheck: Spawn = (command, args, options) => options.env?.KHEREP_MCP_CREDENTIAL_TEMP
    ? fake.spawn(command, args, options) : { status: 1, signal: null, stdout: "", stderr: "", error: undefined };
  assert.throws(() => writePrivateWindowsMcpCredential(file, BODY, { env: env(), spawn: failedCheck }), /^Error: remote_mcp_credential_unreadable$/);
  assert.equal(fs.existsSync(file), false, "the unverified publication is removed");
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error(`private ${BODY.token}`); });
  assert.throws(() => writePrivateWindowsMcpCredential(file, BODY, { env: env(), spawn: fake.spawn }), (error: Error) =>
    error.message === "remote_mcp_credential_unreadable" && !error.message.includes(BODY.token));
  rename.mock.restore();
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [], "the temporary file is removed");
});

test("a failed cleanup keeps the fixed public failure", t => {
  const { file } = credential(t);
  const rm = t.mock.method(fs, "rmSync", () => { throw new Error("cleanup refused"); });
  const failing: Spawn = () => ({ status: 1, signal: null, stdout: "", stderr: "", error: undefined });
  try {
    assert.throws(() => writePrivateWindowsMcpCredential(file, BODY, { env: env(), spawn: failing }), /^Error: remote_mcp_credential_unreadable$/);
    assert.equal(rm.mock.callCount(), 1, "the temporary file's removal was attempted");
  } finally { rm.mock.restore(); }
});
