import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

export function syntheticHookHome(t: TestContext, prefix: string) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    CODEX_HOME: home, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
    SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
  };
  return { home, env };
}
