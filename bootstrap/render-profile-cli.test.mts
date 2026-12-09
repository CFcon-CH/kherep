import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./render-profile.mts", import.meta.url));

for (const [mode, expected] of [
  ["settings", "settings usage: <win|mac> <workspace> <credentials> <claude-home> <source-user> <source-project> <existing-user|-> <existing-project|-> <output-user> <output-project>"],
  ["local-inference", "local-inference usage: <win|mac> <source> <existing|-> <output>"],
  ["unknown", "mode must be settings, local-inference, intercom or intercom-capture"],
] as const) {
  test(`profile render CLI rejects incomplete or invalid ${mode} arguments without writing`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kherep-render-cli-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fixtures = {
      "source-user.json": '{"fixture":"source-user"}\n',
      "source-project.json": '{"fixture":"source-project"}\n',
      "existing-user.json": '{"fixture":"existing-user"}\n',
      "existing-project.json": '{"fixture":"existing-project"}\n',
    };
    for (const [name, content] of Object.entries(fixtures)) fs.writeFileSync(path.join(root, name), content);

    const output = path.join(root, "rendered-user.json");
    const sourceUser = path.join(root, "source-user.json");
    const existingUser = path.join(root, "existing-user.json");
    const args = mode === "settings"
      ? [mode, "win", root, path.join(root, "credentials"), path.join(root, "claude"), sourceUser,
        path.join(root, "source-project.json"), existingUser, path.join(root, "existing-project.json"), output]
      : mode === "local-inference" ? [mode, "win", sourceUser, existingUser] : [mode, sourceUser, output];
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: root, encoding: "utf8", windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
      },
    });

    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.split(/\r?\n/u).includes(`FATAL: profile render failed: ${expected}`), result.stderr);
    assert.deepEqual(fs.readdirSync(root).sort(), Object.keys(fixtures).sort());
    for (const [name, content] of Object.entries(fixtures)) assert.equal(fs.readFileSync(path.join(root, name), "utf8"), content);
  });
}
