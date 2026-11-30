// Test support for issue #1031: a throwaway home with the recall hooks copied
// in, a throwaway workspace whose tools/atl-confluence-ccoder.mts is the fake
// broker (lib/kb-recall-broker.fixture.mts), and a spawn helper whose
// environment carries no KHEREP_* value of this host. No test built on it can
// reach the real broker, Atlassian or real credentials.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { copyDeclared, copyTreeDeclared } from "./copy-declare-fixture.mts";

const HERE = import.meta.dirname;
export const SESSION = "00000000-0000-4000-8000-0000000000aa";

export interface BrokerScript { stdout?: string; stderr?: string; exit?: number; delayMs?: number }

export interface Sandbox {
  root: string;
  home: string;
  workspace: string;
  cwd: string;
  marker: string;
  config: string;
  script: (spec: BrokerScript) => string;
  env: (extra?: Record<string, string>) => Record<string, string>;
  starts: () => { pid: number; argv: string[]; context?: string }[];
  log: () => Record<string, unknown>[];
  run: (hook: string, payload: unknown, extra?: Record<string, string>) => { status: number | null; stdout: string; stderr: string };
  // The same, started as Claude Code starts it: node <home>/kherep/hook-runtime/entry.mts reader <home>/hooks/<hook>.
  runEntry: (hook: string, payload: unknown, extra?: Record<string, string>) => { status: number | null; stdout: string; stderr: string };
  remove: () => void;
}

export const hitLine = (id: string, title: string, evidence = "evidence-verified"): string =>
  `hit\t${id}\t${title}\t${evidence}\thttps://example.atlassian.net/wiki/spaces/KB/pages/${id}`;
export const HIT_STDOUT = (lines: string[]): string => `${lines.join("\n")}\ntruncated: false\ncount: ${lines.length}\nstatus: hit\n`;
export const EMPTY_STDOUT = "truncated: false\ncount: 0\nstatus: no match\n";
export const TRACE = "semantic-trace\tbackend=model:claude-code\tcli=2.1.0\tmodel=haiku\tmodel_ms=12\tcandidates=4\tpool_ms=3\n";

function spawnHook(args: string[], payload: unknown, env: Record<string, string>) {
  const result = spawnSync(process.execPath, args,
    { input: typeof payload === "string" ? payload : JSON.stringify(payload), encoding: "utf8", env, timeout: 60_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function sandbox(): Sandbox {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kb-recall-test-")));
  const home = path.join(root, "home");
  const workspace = path.join(root, "ws");
  for (const hook of ["research-first.mts", "research-stop.mts", "kb-recall-dispatch.mts", "kb-recall-subagent.mts"]) {
    copyDeclared(path.join(HERE, hook), path.join(home, "hooks", hook));
  }
  copyTreeDeclared(path.join(HERE, "lib"), path.join(home, "hooks", "lib"));
  const config = path.join(home, "kherep", "confluence.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ spaceKey: "KB", spaceId: "9001" }), "utf8");
  fs.mkdirSync(path.join(workspace, "tools"), { recursive: true });
  fs.copyFileSync(path.join(HERE, "lib", "kb-recall-broker.fixture.mts"), path.join(workspace, "tools", "atl-confluence-ccoder.mts"));
  const marker = path.join(root, "starts.jsonl");
  let seq = 0;
  const script = (spec: BrokerScript): string => {
    const file = path.join(root, `script-${++seq}.json`);
    fs.writeFileSync(file, JSON.stringify(spec), "utf8");
    return file;
  };
  const env = (extra: Record<string, string> = {}): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith("KHEREP_") && !key.startsWith("KB_RECALL_")) out[key] = value;
    }
    return { ...out, KHEREP_WORKSPACE: workspace, KHEREP_RECALL: "on", KB_RECALL_FAKE_MARKER: marker, ...extra };
  };
  const readJsonl = (file: string): Record<string, unknown>[] => fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
  return {
    root, home, workspace, cwd: path.join(workspace, "notes"), marker, config, script, env,
    starts: () => readJsonl(marker) as unknown as { pid: number; argv: string[]; context?: string }[],
    log: () => readJsonl(path.join(home, ".cache", "kb-recall", `${SESSION}.jsonl`)),
    run: (hook, payload, extra = {}) => spawnHook([path.join(home, "hooks", hook)], payload, env(extra)),
    runEntry: (hook, payload, extra = {}) => {
      const runtime = path.join(home, "kherep", "hook-runtime");
      if (!fs.existsSync(runtime)) copyTreeDeclared(path.join(HERE, "..", "kherep", "hook-runtime"), runtime);
      return spawnHook([path.join(runtime, "entry.mts"), "reader", path.join(home, "hooks", hook)], payload, env(extra));
    },
    remove: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
