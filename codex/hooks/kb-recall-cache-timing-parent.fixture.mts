import type { ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";
import type { MockTracker } from "node:test";

type Trigger = "deadline" | "process-error" | "stdin-error" | "stderr" | "stdout-overlength" | "close";
type Context = { trigger: Trigger };

// Bind the stock writer's exact child and the timer scheduled synchronously
// after spawn. A context counts only if that same decision clears this timer.
export function observeWindowsCacheParent(child: ChildProcess, tracker: MockTracker) {
  if (!child.stdin || !child.stdout || !child.stderr) return;
  const restoreMethods: Array<() => void> = [];
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let active: Context | undefined;
  let first: Context | undefined;
  let cleared = false;
  let rejected = false;

  function within<T>(trigger: Trigger, call: () => T): T {
    const previous = active;
    active = { trigger };
    try { return call(); }
    finally { active = previous; }
  }

  function watch(target: Pick<EventEmitter, "emit">, triggerFor: (event: string | symbol) => Trigger | undefined) {
    const emit = target.emit;
    const wrapped = tracker.method(target, "emit", function (this: unknown, event: string | symbol, ...values: unknown[]) {
      const trigger = triggerFor(event);
      const deliver = () => Reflect.apply(emit, this, [event, ...values]);
      return trigger ? within(trigger, deliver) : deliver();
    });
    restoreMethods.push(() => wrapped.mock.restore());
  }

  function restore() {
    for (const undo of restoreMethods.splice(0).reverse()) undo();
  }

  try {
    watch(child, event => event === "error" ? "process-error" : event === "close" ? "close" : undefined);
    watch(child.stdin, event => event === "error" ? "stdin-error" : undefined);
    watch(child.stdout, event => event === "data" ? "stdout-overlength" : undefined);
    const kill = child.kill;
    const wrappedKill = tracker.method(child, "kill", function (this: ChildProcess, ...args: Parameters<ChildProcess["kill"]>) {
      if (this === child && first && first === active && args[0] === "SIGKILL") rejected = true;
      return Reflect.apply(kill, this, args);
    });
    restoreMethods.push(() => wrappedKill.mock.restore());

    const wrappedClear = tracker.method(globalThis, "clearTimeout", function (this: unknown, ...args: Parameters<typeof clearTimeout>) {
      if (timer !== undefined && args[0] === timer && !cleared) {
        cleared = true;
        first = active;
        wrappedClear.mock.restore();
      }
      return Reflect.apply(nativeClearTimeout, this, args);
    });
    restoreMethods.push(() => wrappedClear.mock.restore());

    // Restore before forwarding the first call. This does not wrap any later
    // timer or alter the requested delay, callback receiver, or arguments.
    const takeTimer = tracker.method(globalThis, "setTimeout",
      function (this: unknown, callback: (...args: unknown[]) => unknown, delay: number, ...args: unknown[]) {
        takeTimer.mock.restore();
        if (!Number.isInteger(delay) || delay < 0 || delay > 4_000) {
          return Reflect.apply(nativeSetTimeout, this, [callback, delay, ...args]);
        }
        function boundCallback(this: unknown, ...values: unknown[]) {
          return within("deadline", () => Reflect.apply(callback, this, values));
        }
        timer = Reflect.apply(nativeSetTimeout, this, [boundCallback, delay, ...args]);
        return timer;
      });
    restoreMethods.push(() => takeTimer.mock.restore());
  } catch {
    restore();
    return;
  }

  return {
    forwardStderr: <T,>(deliver: () => T) => within("stderr", deliver),
    reason() {
      if (!first) return "unavailable";
      if (first.trigger === "close") return rejected ? "invalid-close" : "accepted-close";
      return rejected ? first.trigger : "unavailable";
    },
    restore,
  };
}
