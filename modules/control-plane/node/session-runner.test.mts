import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import type { CodexDeps } from "./codex-process.mts";
import { claudeCall } from "./sessions.mts";
import { resumeClaude } from "./closed-resume.mts";
import type { Readiness } from "./runtime-readiness.mts";
import { beginServiceDrain, serviceAdmissionsIdle } from "./service-drain.mts";
import { continueTask, markClaudeStopped, startTask, stopTask } from "./session-runner.mts";
import { startArgs, TASK, taskId, taskNode, testServiceOwner } from "./task-fixture.mts";
import { readTask, writeTask } from "./task-records.mts";

test("normal Codex task admission records the synthetic process and never launches a resent task twice", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const sessionId = taskId(90);
  const child = Object.assign(new EventEmitter(), { pid: 4_000_001, stdin: new PassThrough(), unref() {} });
  const prompts: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => { prompts.push(chunk.toString("utf8")); });
  const launches: string[][] = [];
  const executable = path.join(node.root, "synthetic-codex.exe");
  const args = startArgs(TASK, { runtime: "codex", prompt: "synthetic launch content" });
  const deps = { ...node.deps(), codex: {
    platform: "linux" as const,
    findCodex: () => executable,
    processStart: (pid: number) => {
      assert.equal(pid, child.pid);
      return "recorded-start";
    },
    spawn: ((file: string, argv: string[], options: { cwd: string; stdio: [string, number, number] }) => {
      assert.equal(file, executable);
      assert.equal(options.cwd, fs.realpathSync.native(node.workspace));
      launches.push(argv);
      fs.writeSync(options.stdio[1], JSON.stringify({ type: "thread.started", thread_id: sessionId }) + "\n");
      queueMicrotask(() => child.emit("spawn"));
      return child;
    }) as unknown as typeof spawn,
    startWaitMs: 0,
  } };

  try {
    const started = await startTask(args, deps);
    assert.deepEqual(started, { taskId: TASK, state: "started", sessionId });
    const stored = readTask(node.paths, TASK);
    assert.ok(stored);
    assert.deepEqual([stored.pid, stored.pidStart, stored.sessionId], [child.pid, "recorded-start", sessionId]);
    assert.deepEqual(await startTask({ ...args, prompt: "a different resend" }, deps), { taskId: TASK, state: "started" });
    assert.deepEqual(readTask(node.paths, TASK), stored);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].some(arg => arg.includes(args.prompt)), false);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /synthetic launch content/);
    assert.deepEqual(node.reports(), [{ taskId: TASK, state: "started", sessionId }]);
  } finally {
    child.emit("exit", 0, null);
  }
});

test("missing Codex executable fails an admitted task without starting a process", async (t) => {
  const node = taskNode(t, { runtimes: ["codex"] });
  const reason = "codex is not installed on this node";
  await assert.rejects(startTask(startArgs(TASK, { runtime: "codex" }), { ...node.deps(), codex: {
    findCodex: () => null,
    spawn: () => assert.fail("an absent executable must never spawn"),
  } }), new RegExp(reason));
  const record = readTask(node.paths, TASK);
  assert.deepEqual([record?.state, record?.reason, record?.pid], ["failed", reason, undefined]);
  assert.deepEqual(node.reports(), [{ taskId: TASK, state: "failed", reason }]);
});

const FRAMED = `Task ${TASK} from the operator via the Kherep Control Plane: fix the flaky test\n\nWhen you are done, report with: `
  + `kherep-node task done ${TASK} --summary "...". Coordinate with other sessions of this task through \`kherep-node msg\` `
  + "(your messages carry the task id automatically).";

test("a service drain blocks task starts and closed-session resumes without writing a false task state", async (t) => {
  const node = taskNode(t);
  const endDrain = beginServiceDrain(node.paths);
  t.after(endDrain);
  await assert.rejects(startTask(startArgs(), node.deps()), /draining new session admissions/);
  assert.equal(readTask(node.paths, TASK), null);

  const saved = { taskId: TASK, runtime: "claude" as const, name: "task-3f2a1b0c", cwd: node.workspace,
    permissionMode: "auto" as const, state: "done" as const, startedAt: new Date(0).toISOString(),
    deadline: new Date(3_600_000).toISOString(), updatedAt: new Date(0).toISOString(), sessionId: "session-1", shortId: "short-1" };
  const reason = await resumeClaude(node.deps(), saved, node.workspace, 1, 1);
  assert.match(reason ?? "", /draining new session admissions/);
  assert.equal(readTask(node.paths, TASK), null);
  assert.equal(node.calls.length, 0);
});

test("a drain waits for an admitted Codex start while rejecting a new start before native spawn", async (t) => {
  const node = taskNode(t, { runtimes: ["claude", "codex"] });
  let admitted!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { admitted = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const readiness: Readiness = {
    check: async () => { admitted(); await held; return { ready: true, at: 1 }; },
    peek: () => null, revalidate: () => {}, invalidate: () => {}, ready: () => [], stop: async () => {},
  };
  let spawned = false;
  const codex: CodexDeps = { findCodex: () => "codex-fake", platform: "linux", processStart: () => "start",
    spawn: ((_file: string, _args: string[], options: Parameters<typeof spawn>[2]) => {
      spawned = true;
      return spawn(process.execPath, ["-e", ""], options);
    }) as typeof spawn };
  const deps = { ...node.deps(), readiness, codex };
  const existing = startTask(startArgs(TASK, { runtime: "codex" }), deps);
  await reached;
  const endDrain = beginServiceDrain(node.paths);
  t.after(endDrain);
  assert.equal(serviceAdmissionsIdle(node.paths, testServiceOwner), false, "the drain observes the admitted start");
  await assert.rejects(startTask(startArgs(taskId(2), { runtime: "codex" }), deps), /draining new session admissions/);
  assert.equal(spawned, false, "the admitted start is still before native spawn");
  release();
  assert.equal((await existing).state, "started");
  assert.equal(spawned, true);
  assert.equal(serviceAdmissionsIdle(node.paths, testServiceOwner), true);
});

test("a task session does not inherit the daemon's Claude Code session markers (issue #235)", async (t) => {
  const saved = { CLAUDE_CODE_ENTRYPOINT: process.env.CLAUDE_CODE_ENTRYPOINT, CLAUDECODE: process.env.CLAUDECODE, CLAUDE_PID: process.env.CLAUDE_PID };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  // The daemon started from a claude -p run or a Claude Code session.
  process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-cli";
  process.env.CLAUDECODE = "1";
  process.env.CLAUDE_PID = "4242";
  const node = taskNode(t);
  await startTask(startArgs(), node.deps());
  const keys = Object.keys(node.calls[0].options.env ?? {}).map((key) => key.toUpperCase());
  assert.ok(keys.includes("PATH"));
  assert.deepEqual(keys.filter((key) => key === "CLAUDE_CODE_ENTRYPOINT" || key === "CLAUDECODE" || key === "CLAUDE_PID"), []);
});

test("starts claude --bg with the exact arguments, maps the session id by name and reports started", async (t) => {
  const node = taskNode(t);
  const result = await startTask(startArgs(), node.deps());
  const real = fs.realpathSync.native(node.workspace);
  const { env, ...options } = node.calls[0].options;
  assert.deepEqual({ ...node.calls[0], options }, { file: "/opt/bin/claude",
    args: ["--bg", "--name", "task-3f2a1b0c", "--permission-mode", "auto", FRAMED], options: { timeout: 60_000, cwd: real } });
  // The task session finds the daemon's node first on PATH (issue #79).
  const pathKey = Object.keys(env!).find((k) => k.toUpperCase() === "PATH")!;
  assert.equal(env![pathKey]!.split(path.delimiter)[0], path.dirname(process.execPath));
  assert.deepEqual(node.calls[1].args, ["agents", "--json", "--all"]);
  assert.equal(node.calls[1].options.env, undefined, "only the task session gets the environment");
  assert.deepEqual(result, { taskId: TASK, state: "started", sessionId: "5e55b0000000-0000-4000-8000-000000000000" });
  assert.deepEqual(node.reports(), [{ taskId: TASK, state: "started", sessionId: "5e55b0000000-0000-4000-8000-000000000000" }]);
  assert.equal(readTask(node.paths, TASK)?.shortId, "b0000000");
  // A resent command starts nothing twice.
  await startTask(startArgs(), node.deps());
  assert.equal(node.calls.length, 2);
});

test("the prompt goes as one argument; a Windows .exe runs directly, a .cmd shim is refused", async (t) => {
  const node = taskNode(t);
  const prompt = `say "hi" & del %USERPROFILE% ^| echo\nnext line`;
  await startTask(startArgs(TASK, { prompt }), { ...node.deps(), findClaude: () => "C:\\tools\\claude.exe", platform: "win32" });
  assert.equal(node.calls[0].file, "C:\\tools\\claude.exe");
  assert.equal(node.calls[0].args.length, 6);
  assert.ok(node.calls[0].args[5].includes(prompt));
  assert.equal(node.calls[0].options.windowsVerbatimArguments, undefined);

  const shim = taskNode(t);
  await assert.rejects(startTask(startArgs(), { ...shim.deps(), findClaude: () => "C:\\npm\\claude.cmd", platform: "win32" }), /cmd.exe cannot pass/);
  assert.equal(shim.calls.length, 0, "nothing ran");
  assert.equal(shim.reports()[0].state, "failed");
  // Fixed, safe arguments still go through cmd.exe, as for the session listing.
  assert.deepEqual(claudeCall("C:\\npm\\claude.cmd", ["stop", "b0000000"], 1000, "win32", "cmd.exe").args,
    ["/d", "/s", "/c", "\"C:\\npm\\claude.cmd\" stop b0000000"]);
});

test("the working directory must resolve inside a workspace root", async (t) => {
  const node = taskNode(t);
  const outside = path.join(node.root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(node.workspace, "link"), "junction");
  for (const [cwd, reason] of [[path.join(node.workspace, "..", "outside"), /outside the workspace/], [path.join(node.workspace, "link"), /outside the workspace/],
    [path.join(node.workspace, "missing"), /does not exist/], ["repo", /absolute/]] as const) {
    await assert.rejects(startTask(startArgs(TASK, { cwd }), node.deps()), reason, cwd);
  }
  assert.equal(node.calls.length, 0);
  await startTask(startArgs(TASK, { cwd: path.join(node.workspace, "repo") }), node.deps());
  assert.equal(node.calls[0].options.cwd, fs.realpathSync.native(path.join(node.workspace, "repo")));
});

test("runtime, permission mode and delegation are checked against the policy", async (t) => {
  const node = taskNode(t, { permissionModes: ["auto", "bypassPermissions"] });
  await assert.rejects(startTask(startArgs(TASK, { runtime: "codex" }), node.deps()), /runtime codex is not supported/);
  await assert.rejects(startTask(startArgs(TASK, { permissionMode: "acceptEdits" }), node.deps()), /not allowed/);
  await assert.rejects(startTask(startArgs(TASK, { permissionMode: "bypassPermissions" as never }), node.deps()), /not allowed/);
  await assert.rejects(startTask(startArgs(TASK, { requestedBy: "n/maestro", directive: "go" }), node.deps()), /does not accept delegated/);
  const off = taskNode(t, { enabled: false });
  await assert.rejects(startTask(startArgs(), off.deps()), /not enabled/);
  assert.equal(node.calls.length + off.calls.length, 0);
  assert.deepEqual(node.reports().map((r) => r.state), ["failed", "failed", "failed", "failed"]);
});

test("at most 3 running task sessions and 10 starts per rolling day", async (t) => {
  const node = taskNode(t);
  for (let n = 1; n <= 3; n++) await startTask(startArgs(taskId(n)), node.deps());
  await assert.rejects(startTask(startArgs(taskId(4)), node.deps()), /at most 3 task sessions at a time/);
  for (let n = 1; n <= 3; n++) await stopTask({ taskId: taskId(n) }, node.deps());
  for (let n = 5; n <= 11; n++) {
    await startTask(startArgs(taskId(n)), node.deps());
    await stopTask({ taskId: taskId(n) }, node.deps());
  }
  await assert.rejects(startTask(startArgs(taskId(12)), node.deps()), /at most 10 task sessions per day/);
  node.tick(24 * 60 * 60_000);
  await startTask(startArgs(taskId(12)), node.deps());
});

test("a failing CLI reports failed with its own reason, never the prompt", async (t) => {
  const node = taskNode(t);
  node.failNext("Not logged in · Please run /login");
  await assert.rejects(startTask(startArgs(), node.deps()), /Not logged in/);
  assert.deepEqual(node.reports(), [{ taskId: TASK, state: "failed", reason: "Not logged in · Please run /login" }]);
});

test("stop and continue only a task this node started", async (t) => {
  const node = taskNode(t);
  await assert.rejects(stopTask({ taskId: TASK }, node.deps()), /did not start that task/);
  await assert.rejects(continueTask({ taskId: TASK, prompt: "more" }, node.deps()), /did not start that task/);
  await startTask(startArgs(), node.deps());
  await assert.rejects(continueTask({ taskId: TASK, prompt: "more" }, node.deps()), /still running/);
  await stopTask({ taskId: TASK }, node.deps());
  assert.deepEqual(node.calls.at(-1)?.args, ["stop", "b0000000"]);
  node.reports();
  await continueTask({ taskId: TASK, prompt: "one more thing" }, node.deps());
  const resume = node.calls.find((c) => c.args[0] === "--resume");
  assert.deepEqual(resume?.args.slice(0, 5), ["--resume", "5e55b0000000-0000-4000-8000-000000000000", "--bg", "--permission-mode", "auto"]);
  assert.match(resume?.args[5] ?? "", /^Follow-up for task 3f2a1b0c-.* from the operator via the Kherep Control Plane: one more thing/);
  assert.equal(node.reports()[0].state, "started");
});

function pendingReports(directory: string) {
  return fs.readdirSync(directory).sort().map(name => ({ name, bytes: fs.readFileSync(path.join(directory, name)) }));
}

async function stoppedClaudeTask(t: test.TestContext) {
  const node = taskNode(t, { maxConcurrent: 1 }), deps = node.deps();
  await startTask(startArgs(), deps);
  node.reports();
  await stopTask({ taskId: TASK }, deps);
  const record = readTask(node.paths, TASK);
  assert.ok(record?.sessionId);
  assert.equal(record.state, "stopped");
  return { node, deps, record };
}

test("a stopped Claude task refuses an unknown full session ID until the mapping is restored", async t => {
  const { node, deps, record } = await stoppedClaudeTask(t);
  writeTask(node.paths, { ...record, sessionId: undefined });
  const unmapped = readTask(node.paths, TASK);
  assert.ok(unmapped);
  assert.equal(unmapped.sessionId, undefined);
  const reports = pendingReports(node.paths.taskReports);
  const calls = node.calls.length;
  const request = { taskId: TASK, prompt: "synthetic follow-up" };

  await assert.rejects(continueTask(request, deps), { message: "the task's session id is not known yet" });
  assert.deepEqual(readTask(node.paths, TASK), unmapped);
  assert.deepEqual(pendingReports(node.paths.taskReports), reports);
  assert.equal(node.calls.length, calls);

  writeTask(node.paths, record);
  assert.deepEqual(await continueTask(request, deps), { taskId: TASK, state: "started" });
  assert.deepEqual(node.calls[calls]?.args.slice(0, 2), ["--resume", record.sessionId]);
});

test("resuming a stopped Claude task checks policy, capacity and readiness before launching", async t => {
  const { node, deps, record } = await stoppedClaudeTask(t);
  const sessions = deps.policy.sessions;
  assert.ok(sessions);
  const reports = pendingReports(node.paths.taskReports);
  const calls = node.calls.length;
  const request = { taskId: TASK, prompt: "synthetic follow-up" };
  const readinessChecks: string[] = [];
  let ready = false;
  const readiness: Readiness = {
    check: async runtime => {
      readinessChecks.push(runtime);
      return ready ? { ready: true, at: 1 } : { ready: false, at: 1, cause: "sign-in" };
    },
    peek: () => null, revalidate: () => {}, invalidate: () => {}, ready: () => [], stop: async () => {},
  };
  const guarded = { ...deps, readiness };

  const refusesWithoutLaunch = async (current: typeof guarded, message: string) => {
    await assert.rejects(continueTask(request, current), { message });
    assert.deepEqual(readTask(node.paths, TASK), record);
    assert.deepEqual(pendingReports(node.paths.taskReports), reports);
    assert.equal(node.calls.length, calls);
  };

  await refusesWithoutLaunch({ ...guarded, policy: { ...deps.policy, sessions: { ...sessions, enabled: false } } },
    "sessions are not enabled on this node");
  const active = writeTask(node.paths, { ...record, taskId: taskId(9), state: "started", shortId: undefined, sessionId: undefined });
  await refusesWithoutLaunch(guarded, "this node runs at most 1 task sessions at a time");
  assert.deepEqual(readinessChecks, []);
  writeTask(node.paths, { ...active, state: "stopped" });
  await refusesWithoutLaunch(guarded, "target runtime claude not ready (sign-in required)");

  ready = true;
  assert.deepEqual(await continueTask(request, guarded), { taskId: TASK, state: "started" });
  assert.deepEqual(readinessChecks, ["claude", "claude"]);
  assert.deepEqual(node.calls[calls]?.args.slice(0, 2), ["--resume", record.sessionId]);
});

test("stop refuses a task with no short ID before touching state, reports or the runner", async t => {
  const node = taskNode(t), deps = node.deps();
  await startTask(startArgs(), deps);
  const record = readTask(node.paths, TASK);
  assert.ok(record?.shortId);
  writeTask(node.paths, { ...record, shortId: undefined });
  const unmapped = readTask(node.paths, TASK);
  assert.ok(unmapped);
  assert.equal(unmapped.shortId, undefined);
  const reports = pendingReports(node.paths.taskReports);
  const calls = node.calls.length;

  await assert.rejects(stopTask({ taskId: TASK }, deps), { message: "the task's session id is not known yet" });
  assert.deepEqual(readTask(node.paths, TASK), unmapped);
  assert.deepEqual(pendingReports(node.paths.taskReports), reports);
  assert.equal(node.calls.length, calls);

  writeTask(node.paths, record);
  assert.deepEqual(await stopTask({ taskId: TASK }, deps), { taskId: TASK, state: "stopped" });
  assert.deepEqual(node.calls.slice(calls).map(call => call.args), [["stop", record.shortId]]);
  assert.ok(node.reports().some(report => report.state === "stopped"));
});

// Issue #109: the record exists while claude starts the session, marked as
// waiting for its mapping, so a wake listener armed meanwhile waits for it.
test("the task record is written before the run with a pending mapping, cleared once the id is listed", async (t) => {
  for (const listed of [true, false]) {
    const node = taskNode(t);
    const base = node.deps();
    let during: ReturnType<typeof readTask> = null;
    const exec: typeof base.exec = async (file, args, options) => {
      if (args[0] === "--bg") during = readTask(node.paths, TASK);
      if (args[0] === "agents" && !listed) throw new Error("the listing failed");
      return base.exec!(file, args, options);
    };
    await startTask(startArgs(), { ...base, exec });
    assert.deepEqual([during!.state, during!.mappingPendingSince, during!.shortId], ["started", new Date(node.deps().now!()).toISOString(), undefined]);
    const after = readTask(node.paths, TASK)!;
    assert.equal(after.mappingPendingSince, listed ? undefined : during!.mappingPendingSince, `listed ${listed}`);
  }
});

test("a delegated start persists the exact source request provenance", async (t) => {
  const node = taskNode(t, { delegate: { accept: true } });
  const sourceRequestId = "30000000-0000-4000-8000-000000000001";
  await startTask(startArgs(TASK, { requestedBy: "00000000-0000-4000-8000-0000000000bb/owner", directive: "run it", sourceRequestId }), node.deps());
  assert.equal(readTask(node.paths, TASK)?.sourceRequestId, sourceRequestId);
});

test("a start records the listed pid and its start time; a continue replaces them (issue #437)", async (t) => {
  const node = taskNode(t);
  node.livePids(4_100_000);
  const starts = new Map([[4_100_000, "s1"], [4_100_001, "s2"]]);
  const deps = { ...node.deps(), codex: { processStart: (pid: number) => starts.get(pid) ?? null } };
  await startTask(startArgs(), deps);
  const started = readTask(node.paths, TASK)!;
  assert.deepEqual([started.shortId, started.pid, started.pidStart], ["b0000000", 4_100_000, "s1"]);
  writeTask(node.paths, { ...started, state: "done", descendants: [{ pid: 4_100_009, start: "c" }] });
  await continueTask({ taskId: TASK, prompt: "again" }, deps);
  const resumed = readTask(node.paths, TASK)!;
  assert.deepEqual([resumed.shortId, resumed.pid, resumed.pidStart, resumed.descendants], ["b0000001", 4_100_001, "s2", undefined]);
  // A start time that cannot be read leaves the identity to the next status; the mapping stands.
  writeTask(node.paths, { ...resumed, state: "done" });
  await continueTask({ taskId: TASK, prompt: "once more" }, { ...deps, codex: { processStart: () => { throw new Error("no ps"); } } });
  const unread = readTask(node.paths, TASK)!;
  assert.deepEqual([unread.shortId, unread.sessionId, unread.pid, unread.pidStart], ["b0000002", started.sessionId, undefined, undefined]);
  assert.equal(unread.mappingPendingSince, undefined);
});

// Issue #437, PR 2: stopTask and the confirmed owner stop share the state write
// and the report (markClaudeStopped); a session that reported done stays done.
test("a Claude stop writes stopped with its reason and reports it once; a done task stays done", async (t) => {
  const node = taskNode(t);
  await startTask(startArgs(), node.deps());
  node.reports();
  writeTask(node.paths, { ...readTask(node.paths, TASK)!, running: true });
  await stopTask({ taskId: TASK }, node.deps());
  const stopped = readTask(node.paths, TASK)!;
  assert.deepEqual([stopped.state, stopped.reason, stopped.running], ["stopped", "stopped by the operator", undefined]);
  assert.deepEqual(node.reports(), [{ taskId: TASK, state: "stopped", reason: "stopped by the operator", sessionId: stopped.sessionId }]);
  const done = markClaudeStopped(node.deps(), { ...stopped, state: "done" }, "stopped by task owner");
  assert.deepEqual([done.state, done.reason, readTask(node.paths, TASK)?.state], ["done", "stopped by task owner", "done"]);
  assert.deepEqual(node.reports(), []);
});
