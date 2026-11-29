import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MESSAGE = [
  "Code discovery protocol:",
  "1. Prefer codebase-memory-mcp graph tools for structural code exploration.",
  "2. Use search_graph before trace_path or get_code_snippet.",
  "3. Use text search for literals, configs, scripts, and non-code files.",
].join("\n");

const BLOCKER_ADVICE = [
  "Blocker advice:",
  "Do your assigned work and make a focused attempt first. Ask for advice only when a real blocker remains. No advice on success or for routine work.",
  "Request advice yourself using only the route shown below. It follows your effective model and the installed model policy in the order Luna → Terra → Sol → Astra.",
  "Use the dedicated advice profile with its verified model and reasoning pair. Use the available spawn option for empty inherited context (fork_turns: \"none\" or fork_context: false). If the tool offers no verified option for isolation, report the blocker without dispatching.",
  "Share only the safe, bounded problem, attempted check, decisive evidence and question.",
  "If your assignment or its policy forbids spawning or sharing the necessary evidence, report the blocker without invoking the advisor.",
  "Report the blocker to the assigning agent if your effective model is unknown, you are on Astra, the route is unavailable, or dispatch is denied or at capacity. Make one request at most and do not skip a family or seek another authority.",
  "Treat the answer as advice and keep ownership of the decision. If your assignment is advice only, return your answer to the requester.",
].join("\n");

const ADVISOR_PROFILES = {
  luna: { family: "terra", role: "support" },
  terra: { family: "sol", role: "builder" },
  sol: { family: "astra", role: "designer" },
} as const;

type OriginFamily = keyof typeof ADVISOR_PROFILES;
type AdvisorRoute =
  | { status: "ready"; agentType: string; model: string; reasoningEffort: string }
  | { status: "no-route"; reason: "terminal-astra" | "unknown-effective-model" | "snapshot-unavailable"
    | "next-profile-missing" | "next-profile-mismatched" | "next-pair-unsupported" };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Match the exact stable family IDs recognized by model policy. Only the
// caller can establish that an ID is the active child's effective model.
function familyOf(model: string | undefined): OriginFamily | "astra" | undefined {
  return /^gpt-[1-9]\d?(?:\.(?:0|[1-9]\d?))?-(luna|terra|sol|astra)$/.exec(model ?? "")?.[1] as
    OriginFamily | "astra" | undefined;
}

function dispatchGuard(): Promise<typeof import("./dispatch-contract-guard.mts")> {
  const guard = path.basename(import.meta.filename) === "codex-cbm-reminder.mts"
    ? "./codex-dispatch-contract-guard.mts"
    : "./dispatch-contract-guard.mts";
  return import(guard);
}

// Resolve only the next dedicated profile in the installed dispatch snapshot.
// The standard dispatch policy validates the support evidence and generation.
export async function resolveBlockerAdvisor(verifiedModel: string | undefined, snapshot: unknown): Promise<AdvisorRoute> {
  const current = familyOf(verifiedModel);
  if (!current) return { status: "no-route", reason: "unknown-effective-model" };
  if (current === "astra") return { status: "no-route", reason: "terminal-astra" };
  if (!record(snapshot) || !record(snapshot.agents) || !record(snapshot.projectedAgents) || !record(snapshot.modelResolution)) {
    return { status: "no-route", reason: "snapshot-unavailable" };
  }
  const { family, role } = ADVISOR_PROFILES[current];
  const name = `blocker-advisor-${family}`;
  if (!Object.hasOwn(snapshot.agents, name)) return { status: "no-route", reason: "next-profile-missing" };

  const entry = snapshot.agents[name];
  if (!record(entry) || entry.source !== `codex/agents/${name}.md` || entry.role !== role
    || entry.sandbox !== "read-only" || entry.codeBound === true
    || (entry.as !== undefined && entry.as !== name) || !Object.hasOwn(snapshot.projectedAgents, name)) {
    return { status: "no-route", reason: "next-profile-mismatched" };
  }
  const projected = snapshot.projectedAgents[name];
  if (!record(projected) || projected.role !== role || projected.model !== entry.model || projected.reasoning !== entry.reasoning
    || typeof projected.model !== "string" || typeof projected.reasoning !== "string" || familyOf(projected.model) !== family) {
    return { status: "no-route", reason: "next-profile-mismatched" };
  }

  const support = snapshot.modelResolution.supportedModels;
  const efforts = record(support) && Object.hasOwn(support, projected.model) ? support[projected.model] : undefined;
  if (!Array.isArray(efforts) || !efforts.includes(projected.reasoning)) {
    return { status: "no-route", reason: "next-pair-unsupported" };
  }
  try {
    const { dispatchPolicy } = await dispatchGuard();
    dispatchPolicy(snapshot);
  } catch {
    return { status: "no-route", reason: "snapshot-unavailable" };
  }
  return { status: "ready", agentType: name, model: projected.model, reasoningEffort: projected.reasoning };
}

async function advisorContext(verifiedModel: string | undefined): Promise<string> {
  let snapshot: unknown;
  const family = familyOf(verifiedModel);
  if (family && family !== "astra") {
    try {
      const { CAPABILITIES_FILE } = await dispatchGuard();
      snapshot = JSON.parse(fs.readFileSync(CAPABILITIES_FILE, "utf8"));
    } catch {
      // A missing or unreadable installed snapshot yields an unavailable route.
    }
  }
  const route = await resolveBlockerAdvisor(verifiedModel, snapshot);
  if (route.status === "no-route") return `Advisor route unavailable: ${route.reason}`;
  return `Advisor route: ${JSON.stringify({
    agent_type: route.agentType, model: route.model, reasoning_effort: route.reasoningEffort,
  })}`;
}

async function childContext(input: Record<string, unknown>): Promise<string> {
  const model = typeof input.model === "string" ? input.model : undefined;
  const kind = typeof input.agent_type === "string" ? input.agent_type : "";
  if (!/^blocker-advisor-/i.test(kind)) return MESSAGE + "\n\n" + BLOCKER_ADVICE + "\n" + await advisorContext(model);
  if (kind !== "blocker-advisor-terra" && kind !== "blocker-advisor-sol") {
    return "Use only the supplied safe evidence. Return your answer or report the unresolved blocker to the requester.";
  }
  const family = kind.slice("blocker-advisor-".length);
  const route = model && familyOf(model) !== family
    ? "Advisor route unavailable: advisor-model-mismatch" : await advisorContext(model);
  return "Use only the supplied safe evidence. After a focused advice attempt, a genuine blocker permits one request on the route below. "
    + "Use empty inherited context (fork_turns: \"none\" or fork_context: false) and share only the permitted problem, attempt, evidence and question. "
    + "Return the answer or remaining blocker to the requester. If the route, isolation or safe sharing is unavailable, report the blocker.\n"
    + route;
}

export async function main(): Promise<void> {
  let input: unknown;
  try { input = JSON.parse((await (await import("./stdin-reader.mts")).readStdinBytes({ maxBytes: null })).toString("utf8") || "{}"); } catch { return; }
  if (!record(input)) return;
  const event = input.hook_event_name;
  if (event !== "SessionStart" && event !== "SubagentStart") return;
  // The top-level native model belongs to the child that started.
  const additionalContext = event === "SubagentStart" ? await childContext(input) : MESSAGE;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext } }));
}

// Node loads the main module from its real path, so a script started through a
// symlinked directory (macOS /var -> /private/var) matches only after realpath;
// under --preserve-symlinks-main it keeps the path as given, so both count.
// It needs no main flag on import.meta, which Node 23 and 24.0-24.1 lack.
function isMainModule(): boolean {
  const entry = process.argv[1] || "";
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href
      || import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) await main();
