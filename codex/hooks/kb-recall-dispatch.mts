import { installedRecallEnvironment, recall, recallContext } from "./kb-recall.mts";
import type { HookPayload } from "./hook-adapter-payload.mts";
import type { Verdict } from "./hook-adapter-verdict.mts";

export async function recallDispatch(payload: HookPayload, verdict: Verdict | undefined, timeoutMs: number): Promise<Verdict | undefined> {
  if (verdict?.decision === "deny" || verdict?.updated || timeoutMs < 100
    || payload.hook_event_name !== "PreToolUse" || !["Agent", "spawn_agent"].includes(String(payload.tool_name))) return verdict;
  const input = payload.tool_input as Record<string, unknown> | undefined;
  if (!input || typeof input.message !== "string") return verdict;
  // Observation and blocker-advice agents receive closed-format, narrow
  // inputs with their own egress boundaries and deliberately no extra recall.
  const agent = String(input.agent_type ?? "");
  if (agent === "codex-obs" || agent.startsWith("blocker-advisor-")) return verdict;
  try {
    const env = installedRecallEnvironment();
    if (!env || env.KHEREP_RECALL === "off") return verdict;
    const request = { cwd: payload.cwd, prompt: input.message, dispatch: payload };
    const outcome = await recall(request, { env, timeoutMs });
    if (!outcome) return verdict;
    return { ...verdict, reason: verdict?.reason ?? "", decision: "allow",
      updated: { ...input, message: input.message + "\n\n" + recallContext(outcome) } };
  } catch { return verdict; }
}
