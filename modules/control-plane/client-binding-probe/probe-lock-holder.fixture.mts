// Child process fixture for probe-lock-wait.test.mts. No production callers.
import fs from "node:fs";
import path from "node:path";

import { withProbeLock } from "./probe-lock.mts";

const [mode, dir, wait] = process.argv.slice(2);
const waitMs = Number(wait);
if ((mode !== "lock" && mode !== "gate") || !dir || !path.isAbsolute(dir)
  || !Number.isSafeInteger(waitMs) || waitMs <= 0 || waitMs > 60_000) {
  throw new Error("expected lock or gate, an absolute directory, and a bounded wait");
}

const release = path.join(dir, "release");
function hold(): void {
  fs.writeSync(1, "held");
  const end = Date.now() + waitMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(release) && Date.now() < end) Atomics.wait(pause, 0, 0, 2);
}

if (mode === "lock") {
  withProbeLock(dir, "create", hold);
} else {
  // Hold after fsync of the reclaimer record. A reused descriptor must not hold again.
  const gates = new Set<number>(), open = fs.openSync, fsync = fs.fsyncSync;
  fs.openSync = (file, flags, mode) => {
    const fd = open(file, flags, mode);
    if (flags === "wx" && String(file).endsWith(".lock.reclaim")) gates.add(fd);
    return fd;
  };
  fs.fsyncSync = (fd) => {
    fsync(fd);
    if (gates.delete(fd)) hold();
  };
  withProbeLock(dir, "create", () => {});
}
