import assert from "node:assert/strict";
import test from "node:test";

import type { CodexDeps, SignalScope } from "./codex-process.mts";
import { terminate, type ProcessIdentity } from "./codex-stop.mts";

// Issue #1066: a start read that hits its time limit after the capture (in a
// stop phase or its wait) left the stop failed although the tree it captured
// had ended. The stop now reads the captured identities again; only a tree
// confirmed ended resolves. Measured on a synthetic process table.

const ROOT = 41_301;
const CHILD = 41_302;
const TREE: ProcessIdentity[] = [{ pid: ROOT, start: "root-start" }, { pid: CHILD, start: "child-start" }];
type Sent = [number, NodeJS.Signals, SignalScope | undefined];

// The runner's error when its timeout ended the child (child-run.mts).
const timeout = (message = "spawnSync powershell.exe ETIMEDOUT") => Object.assign(new Error(message), { code: "ETIMEDOUT" });

// ends: which signal ends what. "windows": only the group SIGKILL (taskkill /T
// /F) ends the tree, since taskkill /T without /F ends nothing; "tree": any
// signal ends the tree; "root": a signal ends only the root.
// arm: the signal after which reads are counted; fail: the counted reads that
// time out (1 is the first read after it), with "second timeout" for the second.
interface Table { ends: "windows" | "tree" | "root"; arm: "first signal" | "group SIGKILL"; fail: number[] }

function table({ ends, arm, fail }: Table) {
  const starts = new Map(TREE.map((entry) => [entry.pid, entry.start]));
  const signals: Sent[] = [];
  const after: number[] = [];
  const errors: Error[] = [];
  let armed = false;
  const deps: CodexDeps = {
    graceMs: 1,
    processTree: () => TREE,
    processStart: (pid) => {
      if (armed) {
        after.push(pid);
        if (fail.includes(after.length)) {
          errors.push(timeout(errors.length === 0 ? undefined : "powershell.exe timed out after 10 s (second timeout)"));
          throw errors.at(-1);
        }
      }
      return starts.get(pid) ?? null;
    },
    signal: (pid, signal, scope) => {
      signals.push([pid, signal, scope]);
      const groupKill = signal === "SIGKILL" && scope === "group";
      if (ends === "tree" || (ends === "windows" && groupKill)) starts.clear();
      if (ends === "root" && pid === ROOT) starts.delete(ROOT);
      if (arm === "first signal" || groupKill) armed = true;
    },
  };
  return { deps, starts, signals, after, errors };
}

const KILL_PHASE: Sent[] = [[ROOT, "SIGTERM", "group"], [CHILD, "SIGTERM", "process"], [ROOT, "SIGKILL", "group"]];

// T1: the timed-out read came after the tree ended. Before the fix every row
// rejected with "...; the root is no longer the recorded process, so nothing was forced".
const confirmed: [string, Table, number[], Sent[]][] = [
  // the SIGKILL phase reads the child's start (codex-stop.mts signalPhase) right after the group SIGKILL
  ["Windows: the child read of the SIGKILL phase", { ends: "windows", arm: "group SIGKILL", fail: [1] }, [CHILD], KILL_PHASE],
  // the child read answered ended; the wait after SIGKILL reads the root first (allStopped)
  ["Windows: the root read of the wait after SIGKILL", { ends: "windows", arm: "group SIGKILL", fail: [2] }, [CHILD, ROOT], KILL_PHASE],
  // a group signal that ends the whole tree, as on POSIX: the child read of the SIGTERM phase
  ["POSIX: the child read of the SIGTERM phase", { ends: "tree", arm: "first signal", fail: [1] }, [CHILD], [[ROOT, "SIGTERM", "group"]]],
];

for (const [name, spec, timedOutReads, sent] of confirmed) {
  test(`T1 ${name} timed out after the tree ended: the re-read confirms the stop (issue #1066)`, async () => {
    const proc = table(spec);
    await terminate(proc.deps, ROOT, "root-start");
    assert.deepEqual(proc.after.slice(0, timedOutReads.length), timedOutReads, "the read that timed out");
    assert.equal(proc.errors.length, 1);
    assert.deepEqual(proc.signals, sent);
    assert.equal(proc.starts.size, 0);
  });
}

test("a timeout in the SIGTERM phase while the root still runs forces the tree, and the re-read confirms the stop (issue #1066)", async () => {
  const proc = table({ ends: "windows", arm: "first signal", fail: [1] });
  await terminate(proc.deps, ROOT, "root-start");
  assert.deepEqual(proc.after.slice(0, 2), [CHILD, ROOT], "the child read timed out, the fallback read found the root");
  assert.deepEqual(proc.signals, [[ROOT, "SIGTERM", "group"], [ROOT, "SIGKILL", "group"]]);
  assert.equal(proc.starts.size, 0);
});

// T2: a captured process that still runs keeps the stop failed.
test("T2 a timeout while a captured child still runs keeps the stop failed (issue #1066)", async () => {
  const proc = table({ ends: "root", arm: "first signal", fail: [1] });
  await assert.rejects(terminate(proc.deps, ROOT, "root-start"),
    /^Error: spawnSync powershell\.exe ETIMEDOUT; the root is no longer the recorded process, so nothing was forced$/);
  assert.deepEqual(proc.signals, [[ROOT, "SIGTERM", "group"]]);
  assert.equal(proc.starts.get(CHILD), "child-start");
});

// T3: a re-read that times out again confirms nothing; the error stays the first timeout.
test("T3 a re-read that times out again keeps the stop failed with the first timeout (issue #1066)", async () => {
  const proc = table({ ends: "tree", arm: "first signal", fail: [1, 3] });
  const error = await terminate(proc.deps, ROOT, "root-start").then(() => assert.fail("the stop must fail"), (e: Error) => e);
  assert.match(error.message, /^spawnSync powershell\.exe ETIMEDOUT; the root is no longer the recorded process, so nothing was forced/);
  assert.equal(error.cause, proc.errors[0]);
});

// Rule #12: the failed confirmation travels with the error.
test("a failed re-read is named in the error of the failed stop (issue #1066)", async () => {
  const proc = table({ ends: "tree", arm: "first signal", fail: [1, 3] });
  await assert.rejects(terminate(proc.deps, ROOT, "root-start"), new RegExp("^Error: spawnSync powershell\\.exe ETIMEDOUT; "
    + "the root is no longer the recorded process, so nothing was forced; "
    + "confirming the stop failed: powershell\\.exe timed out after 10 s \\(second timeout\\)$"));
  assert.equal(proc.errors.length, 2, "the fallback read was the second, the re-read the third");
});
