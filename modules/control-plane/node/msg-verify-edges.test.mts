// Issue #1116 coverage: the two fail-closed catches around session reads in
// the msg path. A corrupt Codex session record must not verify a --from
// sender (the read failure is swallowed, the sender stays unverified), and a
// directory request that cannot be written must not stop the directory read
// below from reporting what is there.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { nodePaths, type NodePaths } from "./config.mts";
import { senderSession } from "./msg-resolve.mts";
import { directoryFor } from "./msg-sessions.mts";

const NOW = Date.UTC(2026, 10, 1, 9);

function setup(t: test.TestContext): NodePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-msg-verify-edges-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return nodePaths(root);
}

test("senderSession does not verify --from against a corrupt Codex session record", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-msg-verify-edges-"));
  try {
    const paths = nodePaths(root);
    fs.mkdirSync(paths.codexSessions, { recursive: true });
    // A record that is not JSON: readCodexSession throws inside
    // recentCodexSession, the catch swallows it, and the sender stays
    // unverified instead of the read failing the command.
    const from = "019c-corrupt-record";
    fs.writeFileSync(path.join(paths.codexSessions, `${from}.json`), "{ this is not json");
    const res = senderSession(paths, {}, from, NOW);
    assert.equal(res.ok, false);
    assert.match(res.ok === false ? res.error : "", /not a verified sender/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("directoryFor reports the directory even when the refresh request cannot be written", (t) => {
  const paths = setup(t);
  // A directory where the request file belongs: requestDirectory's
  // writeFileSync fails with EISDIR, the catch swallows it, and the read
  // below still reports that there is no directory yet.
  fs.mkdirSync(paths.directoryRequest, { recursive: true });
  const errs: string[] = [];
  const dir = directoryFor({ paths, now: () => NOW, err: (line) => errs.push(line) });
  assert.equal(dir, null);
  assert.match(errs.join("\n"), /no session directory yet/);
});