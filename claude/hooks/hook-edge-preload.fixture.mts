// Test fixture (issue #1116): a preload for one hook process, so a suite can reach the
// edges a real box rarely shows. Never wired, never run by a hook. edgePreload writes the
// preload into the suite's own mkdtemp directory; a suite passes its file URL with --import
// and the faults as environment of that one spawn. Each fault is opt-in:
//   KHEREP_EDGE_PLATFORM  process.platform reads as this value (the win32 code on POSIX)
//   KHEREP_EDGE_FS        JSON [{ method, path, code }]: fs[method] on a first argument that
//                         contains path throws an error with code, or does nothing for "NOOP"
//   KHEREP_EDGE_SPAWN     child_process.spawn starts nothing: it appends [command, ...args]
//                         as one JSON line to this file, or throws EACCES for "throw"
//   KHEREP_EDGE_SPAWN_PID overrides the PID of a synthetic spawned child
//   KHEREP_EDGE_STDIN_TEXT  stdin is switched to text, so the byte reader refuses it
//   KHEREP_EDGE_KILL      process.kill throws an error with this code (EPERM, ESRCH)
//   KHEREP_EDGE_STDOUT    JSON { times, code?, name? }: the first `times` stdout writes throw
//                         an error with that code and class name, or null without either
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PRELOAD = `import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const env = process.env;
if (env.KHEREP_EDGE_PLATFORM) {
  Object.defineProperty(process, "platform", { ...Object.getOwnPropertyDescriptor(process, "platform"), value: env.KHEREP_EDGE_PLATFORM });
}
for (const rule of JSON.parse(env.KHEREP_EDGE_FS || "[]")) {
  const real = fs[rule.method];
  fs[rule.method] = function (target, ...rest) {
    if (!String(target).includes(rule.path)) return real.call(this, target, ...rest);
    if (rule.code === "NOOP") return undefined;
    throw Object.assign(new Error("edge fault " + rule.code), { code: rule.code });
  };
}
if (env.KHEREP_EDGE_SPAWN) {
  childProcess.spawn = (command, args) => {
    if (env.KHEREP_EDGE_SPAWN === "throw") throw Object.assign(new Error("edge spawn"), { code: "EACCES" });
    fs.appendFileSync(env.KHEREP_EDGE_SPAWN, JSON.stringify([command, ...args]) + "\\n");
    const child = Object.assign(new EventEmitter(), { pid: Number(env.KHEREP_EDGE_SPAWN_PID ?? 4194304), unref() {} });
    // The launched child has no exit/close event during this test.
    process.nextTick(() => child.emit("spawn"));
    return child;
  };
}
if (env.KHEREP_EDGE_STDIN_TEXT) process.stdin.setEncoding("utf8");
if (env.KHEREP_EDGE_KILL) {
  process.kill = () => { throw Object.assign(new Error("edge kill"), { code: env.KHEREP_EDGE_KILL }); };
}
if (env.KHEREP_EDGE_STDOUT) {
  const fault = JSON.parse(env.KHEREP_EDGE_STDOUT);
  const real = process.stdout.write.bind(process.stdout);
  let left = fault.times;
  process.stdout.write = (...args) => {
    if (left-- <= 0) return real(...args);
    if (!fault.code && !fault.name) throw null;
    throw Object.assign(new Error("edge stdout"), fault.code ? { code: fault.code } : {}, fault.name ? { name: fault.name } : {});
  };
}
syncBuiltinESMExports();
`;

// The preload's file URL, written once into dir.
export function edgePreload(dir: string): string {
  const file = path.join(dir, "edge-preload.mjs");
  fs.writeFileSync(file, PRELOAD, "utf8");
  return pathToFileURL(file).href;
}
