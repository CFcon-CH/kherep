import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { ClaudeSlotSelection } from "../../protocol.mts";
import type { CodexActivityRegistration } from "../../protocol-mcp.mts";
import { SESSIONS_CAPABILITY, type SessionStartArgs } from "../../protocol-tasks.mts";
import type { Env } from "../src/env.mts";
import { replaceIntercomSlot, type SlotOccupant } from "../src/intercom-slots.mts";
import { dispatchTask } from "../src/task-dispatch.mts";
import { enroll, FACTS, newKey, registry } from "./helpers.mts";

// Issue #965: Registry RPC refusals for connection, activity, Claude slot
// selection that do not meet their preconditions, and the Codex slot address.
async function connected(os: string, runtimes = ["claude"]): Promise<{ nodeId: string; token: string }> {
  const nodeId = await enroll(await newKey(), `rpc-${crypto.randomUUID()}`), token = crypto.randomUUID();
  expect(await registry().beginMessageConnection(nodeId, token)).toBe(true);
  await registry().updateRegistration(nodeId, { ...FACTS, os }, runtimes.map((name) => ({ name, kind: "cli" as const })), ["messaging.v1"], token);
  return { nodeId, token };
}

function selection(slot: ClaudeSlotSelection["slot"]): ClaudeSlotSelection {
  const now = Date.now();
  return { slot, sessionId: crypto.randomUUID(), promptId: crypto.randomUUID(), requestId: crypto.randomUUID(), observedAt: now, expiresAt: now + 20_000 };
}

describe("Registry connection and activity refusals", () => {
  it("refuses to begin a message connection without a token", async () => {
    const nodeId = await enroll(await newKey());
    expect(await registry().beginMessageConnection(nodeId, "")).toBe(false);
  });

  it("refuses a malformed Codex activity registration", async () => {
    const { nodeId, token } = await connected("darwin", ["codex"]);
    expect(await registry().registerCodexActivity(nodeId, {} as CodexActivityRegistration, token))
      .toEqual({ ok: false, error: "invalid intent metadata" });
  });

  it("returns the registered runtime version and omits an unset endpoint", async () => {
    const nodeId = await enroll(await newKey());
    await registry().updateRegistration(nodeId, FACTS, [{ name: "codex", kind: "cli", version: "1.2.3" }], []);
    expect((await registry().getNode(nodeId))?.runtimes).toEqual([{ name: "codex", kind: "cli", version: "1.2.3" }]);
  });

  it("P-E persists and audits a task failure when its session command cannot be queued", async () => {
    const { nodeId, token } = await connected("darwin");
    expect(await registry().updateRegistration(nodeId, { ...FACTS, os: "darwin" },
      [{ name: "claude", kind: "cli" }], [SESSIONS_CAPABILITY], token)).toBe(true);
    await registry().setStatus(nodeId, "online", Date.now(), token);
    const reason = "synthetic queue refusal";
    const text = "synthetic task prompt";
    const refused: { command: string; args: SessionStartArgs }[] = [];
    const nodeSessions = {
      idFromName: (name: string) => env.NODE_SESSION.idFromName(name),
      get(id: DurableObjectId) {
        expect(id.toString()).toBe(env.NODE_SESSION.idFromName(nodeId).toString());
        return { async enqueue(command: string, args: SessionStartArgs) {
          refused.push({ command, args });
          return { ok: false, error: reason };
        } };
      },
    } as unknown as Env["NODE_SESSION"];
    const result = await dispatchTask({ ...env, NODE_SESSION: nodeSessions } as Env, {
      title: "Synthetic task", text, requirements: { node: nodeId, runtime: "claude" },
      permissionMode: "auto", createdBy: "synthetic-operator",
    });
    expect(result).toEqual({ ok: false, reason });
    expect(refused).toEqual([{ command: "session.start", args: expect.objectContaining({ runtime: "claude", prompt: text }) }]);
    const taskId = refused[0].args.taskId;
    expect(await registry().getTask(taskId)).toMatchObject({ taskId, nodeId, state: "failed", reason });
    const audit = await runInDurableObject(registry(), (_instance, state) =>
      state.storage.sql.exec("SELECT actor, action, target, detail FROM audit WHERE action = 'task.state' AND target = ?", taskId).one());
    expect({ ...audit, detail: JSON.parse(String(audit.detail)) }).toEqual({
      actor: "system", action: "task.state", target: taskId, detail: { taskId, state: "failed", reason },
    });
  });
});

describe("Claude slot selection refusals", () => {
  const denied = (request: ClaudeSlotSelection, reason: string) => ({ result: { kind: "slot-selection", requestId: request.requestId,
    slot: request.slot, outcome: "denied", revision: null, denial: { reason } } });

  it("denies a malformed request and a request on a stale connection token", async () => {
    const { nodeId, token } = await connected("darwin");
    const malformed = { ...selection("claude-mac"), expiresAt: 0 };
    expect(await registry().prepareClaudeSelection(nodeId, malformed, token)).toEqual(denied(malformed, "prepare_invalid_request"));
    const request = selection("claude-mac");
    expect(await registry().prepareClaudeSelection(nodeId, request, crypto.randomUUID())).toEqual(denied(request, "prepare_connection_ineligible"));
  });

  it("denies a node on an unsupported platform, the other platform's slot, or without the Claude CLI", async () => {
    const linux = await connected("linux"), mac = await connected("darwin"), codexOnly = await connected("darwin", ["codex"]);
    const linuxRequest = selection("claude-mac"), windowsRequest = selection("claude-windows"), cliRequest = selection("claude-mac");
    expect(await registry().prepareClaudeSelection(linux.nodeId, linuxRequest, linux.token)).toEqual(denied(linuxRequest, "prepare_platform_unsupported"));
    expect(await registry().prepareClaudeSelection(mac.nodeId, windowsRequest, mac.token)).toEqual(denied(windowsRequest, "prepare_slot_platform_mismatch"));
    expect(await registry().prepareClaudeSelection(codexOnly.nodeId, cliRequest, codexOnly.token)).toEqual(denied(cliRequest, "prepare_claude_cli_missing"));
  });
});

describe("slot address", () => {
  const occupy = (occupant: SlotOccupant | null) => runInDurableObject(registry(), (_i, state) => {
    const revision = Number(state.storage.sql.exec("SELECT revision FROM intercom_slots WHERE slot='codex-mac'").one().revision);
    expect(replaceIntercomSlot(state.storage.sql, "codex-mac", revision, occupant)).toBe(revision + 1);
  });

  // A Claude occupant cannot be written to a Codex slot (replaceIntercomSlot
  // throws "invalid Intercom slot occupant"), so only the Codex answer is reachable.
  it("answers a Codex slot with its Codex occupant", async () => {
    const { nodeId, token } = await connected("darwin", ["codex"]);
    const sessionId = crypto.randomUUID(), requestId = crypto.randomUUID();
    try {
      await occupy({ nodeId, runtime: "codex", sessionId, chatName: "Synthetic Codex chat" });
      expect(await registry().slotAddress(nodeId, token, "codex-mac", requestId))
        .toEqual({ kind: "slot-address", slot: "codex-mac", requestId, address: { nodeId, session: sessionId } });
    } finally {
      await occupy(null);
    }
  });
});
