import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type Pair = { model: string; reasoning: string };
export interface AdvisorDispatchPolicy {
  advisorAgents?: ReadonlyMap<string, Pair>;
  advisorTargetMatches?: (name: string, pair: Pair) => boolean;
}

const ADVISOR_ISOLATION_REQUIRED = "Blocker advisor isolation requires fork_turns none or fork_context false.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const ADVISOR_ROLES = new Map([
  ["blocker-advisor-terra", "support"], ["blocker-advisor-sol", "builder"], ["blocker-advisor-astra", "designer"],
]);
const NEXT_ADVISOR = new Map([["luna", "terra"], ["terra", "sol"], ["sol", "astra"]]);

function modelFamily(model: unknown): string | undefined {
  return typeof model === "string" ? /^gpt-[1-9]\d?(?:\.(?:0|[1-9]\d?))?-(luna|terra|sol|astra)$/.exec(model)?.[1] : undefined;
}


const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

function readAdvisorFile(file: string, limit: number): Buffer {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw new Error();
  const fd = fs.openSync(file, "r");
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error();
    const bytes = Buffer.allocUnsafe(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!read) break;
      offset += read;
    }
    if (offset > limit) throw new Error();
    return bytes.subarray(0, offset);
  } finally { fs.closeSync(fd); }
}

// The installer already anchors V2 output bytes. Read only the two fixed files
// and bind to the selected generation and canonical output row. A legacy
// manifest remains usable for other dispatches but supplies no advisor proof.
function verifiedAdvisorBytes(home: string, name: string, selectionId: string): Buffer | undefined {
  const orchestra = path.join(home, "orchestra"), agents = path.join(home, "agents");
  if (!fs.lstatSync(orchestra).isDirectory() || !fs.lstatSync(agents).isDirectory()) return undefined;
  const anchor: unknown = JSON.parse(readAdvisorFile(path.join(orchestra, "model-selection-anchor.json"), 8192).toString("utf8"));
  if (!isRecord(anchor) || anchor.schemaVersion !== 1 || anchor.kind !== "codex-model-selection-anchor"
    || anchor.selectionId !== selectionId || !isRecord(anchor.receipt)
    || anchor.receipt.target !== "orchestra/model-selection-receipt.json") return undefined;
  const receiptBytes = readAdvisorFile(path.join(orchestra, "model-selection-receipt.json"), 4_194_304);
  if (sha256(receiptBytes) !== anchor.receipt.sha256) return undefined;
  const receipt: unknown = JSON.parse(receiptBytes.toString("utf8"));
  if (!isRecord(receipt) || receipt.schemaVersion !== 2 || receipt.persistenceVersion !== 1
    || receipt.selectionId !== selectionId || !Array.isArray(receipt.outputs) || receipt.outputs.length > 513) return undefined;
  const target = "agents/" + name + ".toml";
  const rows = receipt.outputs.filter((row) => isRecord(row) && row.target === target);
  if (rows.length !== 1 || rows[0].kind !== "agent-toml" || rows[0].selectionId !== selectionId
    || rows[0].sourceBinding !== "kherep:codex/agents/" + name + ".md") return undefined;
  const bytes = readAdvisorFile(path.join(agents, name + ".toml"), 65_536);
  return sha256(bytes) === rows[0].sha256 ? bytes : undefined;
}

// Also confirm that the anchored native pair matches the dispatch snapshot.
// The projected sandbox field represents intent, not runtime isolation.
function installedAdvisorMatches(name: string, pair: Pair, selectionId: string | undefined): boolean {
  if (!selectionId) return false;
  try {
    const home = path.resolve(import.meta.dirname, "..", "..");
    const installed = verifiedAdvisorBytes(home, name, selectionId);
    if (!installed) return false;
    const text = installed.toString("utf8");
    const fields = new Map<string, string>();
    for (const line of text.trimEnd().split(/\r?\n/)) {
      const match = /^(name|description|developer_instructions|model|model_reasoning_effort|sandbox_mode) = (".*")$/.exec(line);
      if (!match || fields.has(match[1])) return false;
      const value: unknown = JSON.parse(match[2]);
      if (typeof value !== "string") return false;
      fields.set(match[1], value);
    }
    return fields.get("name") === name && fields.get("model") === pair.model
      && fields.get("model_reasoning_effort") === pair.reasoning && fields.get("sandbox_mode") === "read-only";
  } catch { return false; }
}

export function advisorTargetVerifier(snapshot: unknown): NonNullable<AdvisorDispatchPolicy["advisorTargetMatches"]> {
  const resolution = isRecord(snapshot) && isRecord(snapshot.modelResolution) ? snapshot.modelResolution : undefined;
  const selectionId = resolution?.schemaVersion === 2 && typeof resolution.selectionId === "string"
    && /^[a-f0-9]{64}$/.test(resolution.selectionId) ? resolution.selectionId : undefined;
  return (name, pair) => installedAdvisorMatches(name, pair, selectionId);
}

export function advisorIssue(event: Record<string, unknown>, input: Record<string, unknown>, agent: string, policy: AdvisorDispatchPolicy): string | null {
  if (!/^blocker-advisor-/i.test(agent)) return null;
  if (!ADVISOR_ROLES.has(agent) || input.agent_type !== agent) return "Unknown reserved blocker advisor.";
  const turns = Object.hasOwn(input, "fork_turns"), context = Object.hasOwn(input, "fork_context");
  if ((!turns && !context) || (turns && input.fork_turns !== "none") || (context && input.fork_context !== false)) {
    return ADVISOR_ISOLATION_REQUIRED;
  }
  const caller = event.hook_event_name === "PreToolUse" ? modelFamily(event.model) : undefined;
  if (!caller) return "Blocker advisor caller model is unavailable.";
  const pair = policy.advisorAgents?.get(agent);
  if (!pair || (policy.advisorTargetMatches && !policy.advisorTargetMatches(agent, pair))) {
    return "Installed advisor identity or model pair could not be verified.";
  }
  if ((Object.hasOwn(input, "model") && input.model !== pair.model)
    || (Object.hasOwn(input, "reasoning_effort") && input.reasoning_effort !== pair.reasoning)) {
    return "Blocker advisor override differs from the installed pair.";
  }
  if (NEXT_ADVISOR.get(caller) !== modelFamily(pair.model)) {
    return "Blocker advisor must be the caller's next family.";
  }
  return null;
}

export function projectedAdvisor(name: string, agent: Record<string, unknown>, actual: Pair): boolean {
  const advisorRole = ADVISOR_ROLES.get(name);
  return Boolean(advisorRole && agent.role === advisorRole && (agent.as === undefined || agent.as === name)
    && agent.source === "codex/agents/" + name + ".md" && agent.sandbox === "read-only" && agent.codeBound !== true
    && name === "blocker-advisor-" + modelFamily(actual.model));
}

export function dispatchTaskIssue(payload: Record<string, unknown>, input: Record<string, unknown>): string | null {
  // Only the reserved advisors may use the native V1 wire without task_name.
  const nativeAdvisor = payload.hook_event_name === "PreToolUse" && payload.tool_name === "spawn_agent"
    && !Object.hasOwn(input, "task_name") && typeof input.agent_type === "string" && ADVISOR_ROLES.has(input.agent_type);
  const hasTurns = Object.hasOwn(input, "fork_turns");
  if (nativeAdvisor && !hasTurns && !Object.hasOwn(input, "fork_context")) return ADVISOR_ISOLATION_REQUIRED;
  const nativeV1 = nativeAdvisor && !hasTurns && typeof input.fork_context === "boolean";
  if (!nativeV1 && (typeof input.task_name !== "string" || !input.task_name.trim())) return "Agent dispatch requires task_name.";
  return null;
}
