import childProcess, { type ChildProcess, type SpawnOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import type { MockTracker } from "node:test";

type ParentKillOrder = "unavailable" | "not-observed" | "before-close" | "after-close";

type CloseCategory = "zero" | "nonzero" | "signal" | "neither" | "invalid";

function physicalCategory(code: number | null, signal: NodeJS.Signals | null): CloseCategory {
  if (signal === null && Number.isSafeInteger(code)) return code === 0 ? "zero" : "nonzero";
  if (code !== null) return "invalid";
  if (signal === null) return "neither";
  return typeof signal === "string" && /^SIG[A-Z0-9]+$/.test(signal) ? "signal" : "invalid";
}

// Only the test comparison waits for this observation. The production writer
// keeps its own deadline and is never kept alive by this observer.
export function observeRawWindowsAclClose(tracker: MockTracker,
  native: (bin: string, args: string[], options: SpawnOptions) => ChildProcess = childProcess.spawn) {
  let closeObserved = false;
  let killOrder: ParentKillOrder = "unavailable";
  let writeClose: Promise<{ at: number; category: CloseCategory }> | undefined;
  const observe = tracker.method(childProcess, "spawn", (bin: string, args: string[], options: SpawnOptions) => {
    const child = native(bin, args, options);
    if (!writeClose && bin === "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" &&
        args.length === 5 && args[4].includes("function CheckPath($target, $leaf)") &&
        args[4].includes("throw 'unsafe cache target'")) {
      const kill = child.kill;
      if (typeof kill === "function") {
        killOrder = "not-observed";
        child.kill = function (this: ChildProcess, ...args: Parameters<ChildProcess["kill"]>) {
          if (this === child && killOrder === "not-observed") killOrder = closeObserved ? "after-close" : "before-close";
          return Reflect.apply(kill, this, args);
        };
      }
      writeClose = new Promise(resolve => child.once("close", (code, signal) => {
        closeObserved = true;
        resolve({ at: performance.now(), category: physicalCategory(code, signal) });
      }));
    }
    return child;
  });
  syncBuiltinESMExports();
  return {
    parentKillOrder: (): ParentKillOrder => killOrder,
    restore() {
      observe.mock.restore();
      syncBuiltinESMExports();
    },
    async wait(): Promise<{ observed: boolean; status: string; category: CloseCategory | "unavailable" }> {
      if (!writeClose) return { observed: false, status: "child-not-started", category: "unavailable" };
      const started = performance.now();
      let timer: NodeJS.Timeout | undefined;
      try {
        const closed = await Promise.race([
          writeClose,
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1_000); }),
        ]);
        if (closed === undefined) return { observed: false, status: "unobserved", category: "unavailable" };
        const elapsed = closed.at - started;
        const bucket = elapsed <= 0 ? "none" : elapsed < 100 ? "lt100ms" : elapsed < 500 ? "100-499ms" :
          elapsed < 1_000 ? "500-999ms" : "1000ms-plus";
        return { observed: true, status: "observed, wait=" + bucket, category: closed.category };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}