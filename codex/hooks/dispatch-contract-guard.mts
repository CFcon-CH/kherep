import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DISPATCH_TOOLS = new Set(["Agent", "spawn_agent"]);
const ADVISOR_ISOLATION_REQUIRED = "Blocker advisor isolation requires fork_turns none or fork_context false.";

// The installed dispatch snapshot: the parity manifest plus the installed model
// selection (issue #737). The installer copies it to the same place relative to
// the installed guard, so the repository and an installation each read one file.
// Model choice is support-checked only: a native agent TOML carries the effective
// model and effort, and no argument equality is enforced as a pin.
export const CAPABILITIES_FILE = path.join(import.meta.dirname, "..", "parity", "capabilities.json");

// The projected name of the observation agent, whose brief format is checked at
// dispatch (issue #331); null when the manifest projects none.
export interface DispatchPolicy {
  observationAgent: string | null;
  // Issue #701. Projected names of the agents marked "codeBound", whose brief
  // must carry revision: and decided: (claude/hooks/lib/worker-brief-policy.mts).
  codeBoundAgents: ReadonlySet<string>;
  supportedModels: ReadonlyMap<string, ReadonlySet<string>>;
  agentDefaults: ReadonlyMap<string, { model: string; reasoning: string }>;
  advisorAgents?: ReadonlyMap<string, Pair>;
  advisorTargetMatches?: (name: string, pair: Pair) => boolean;
}
// The manifest key of the observation agent; the projected name is its `as`.
const OBSERVATION_ENTRY = "claude-obs";

// The brief checks are Claude hook libs, found the way privacy-boundary-guard.mts
// finds its libs: beside this file at the install target (hookDir/lib, copied from
// claude/hooks/lib), else in the checkout under claude/hooks/lib. The observation
// lib is loaded only for an observation dispatch and the worker lib (issue #701)
// is required only for a code-bound one, so a missing lib refuses that dispatch
// (main fails closed) and no other.
type ObsBriefPolicy = typeof import("../../claude/hooks/lib/obs-brief-policy.mts");
type WorkerBriefPolicy = typeof import("../../claude/hooks/lib/worker-brief-policy.mts");
const require = createRequire(import.meta.url);
function hookLib<T>(name: string, dir = import.meta.dirname): T {
  const local = path.join(dir, "lib", name);
  return require(fs.existsSync(local) ? local : path.resolve(dir, "..", "..", "claude", "hooks", "lib", name)) as T;
}
const obsBriefPolicy = () => hookLib<ObsBriefPolicy>("obs-brief-policy.mts");
const workerBriefPolicy = () => hookLib<WorkerBriefPolicy>("worker-brief-policy.mts");
export const statePolicy = (dir?: string) => { try { const lib = hookLib<typeof import("../../claude/hooks/lib/obs-handback-state.mts")>("obs-handback-state.mts", dir); return typeof lib.recordBrief === "function" ? lib : null; } catch { return null; } };
// A dispatch that is not code-bound is checked only when the lib is there.
function optionalWorkerBriefPolicy(): WorkerBriefPolicy | null {
  try { return workerBriefPolicy(); } catch { return null; }
}

function deny(reason: string): void {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
    systemMessage: reason,
  }));
}

// Issue #505. A brief notice is context for the Maestro and a line for the
// operator, never a permission decision.
function report(notice: string): void {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: notice,
    },
    systemMessage: notice,
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function projectedName(name: string, entry: Record<string, unknown>): string {
  return typeof entry.as === "string" && entry.as ? entry.as : name;
}

const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
// Any runtime-visible catalog model the installer recorded; no family shape.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,199}$/;
type Pair = { model: string; reasoning: string };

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

function advisorIssue(event: Record<string, unknown>, input: Record<string, unknown>, agent: string, policy: DispatchPolicy): string | null {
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


function modelSupport(resolution: Record<string, unknown>): Map<string, ReadonlySet<string>> {
  const supported = resolution.supportedModels;
  if (!isRecord(supported) || !Object.keys(supported).length) throw new Error("Installed model resolution is missing");
  const models = new Map<string, ReadonlySet<string>>();
  for (const [model, values] of Object.entries(supported)) {
    if (!MODEL_ID.test(model) || model === "inherit" || !Array.isArray(values) || !values.length
      || values.some((value) => typeof value !== "string" || !EFFORTS.has(value)) || new Set(values).size !== values.length) {
      throw new Error("Installed model resolution is malformed");
    }
    models.set(model, new Set(values as string[]));
  }
  return models;
}

// The V2 selection (issue #737) carries its own agent rows; the projected
// defaults must be exactly that generation, so a mixed snapshot fails closed.
// A V1 resolution is read only for compatibility during a complete upgrade.
function rootAndAgents(resolution: Record<string, unknown>, projected: Record<string, unknown>): Pair {
  const roles = isRecord(resolution.roles) ? resolution.roles : {};
  if (resolution.schemaVersion === 1) {
    const root = roles.root;
    return isRecord(root) ? root as unknown as Pair : { model: "", reasoning: "" };
  }
  const agents = resolution.agents;
  if (resolution.schemaVersion !== 2 || typeof resolution.selectionId !== "string" || !/^[a-f0-9]{64}$/.test(resolution.selectionId)
    || !Array.isArray(agents) || agents.length !== Object.keys(projected).length) throw new Error("Installed model selection generation is inconsistent");
  for (const agent of agents) {
    const row = isRecord(agent) ? projected[String(agent.installedName)] : undefined;
    const effective = isRecord(agent) && isRecord(agent.effective) ? agent.effective : {};
    if (!isRecord(row) || !Object.hasOwn(projected, String(agent.installedName)) || row.role !== agent.role
      || row.model !== effective.model || row.reasoning !== effective.effort) throw new Error("Installed model selection generation is inconsistent");
  }
  const root = isRecord(roles.root) && isRecord(roles.root.effective) ? roles.root.effective : {};
  return { model: String(root.model), reasoning: String(root.effort) };
}

export function dispatchPolicy(capabilities: unknown): DispatchPolicy {
  const manifest = isRecord(capabilities) ? capabilities : {};
  if (!isRecord(manifest.agents)) throw new Error("The parity manifest has no agents table.");
  if (!isRecord(manifest.modelResolution)) throw new Error("Installed model resolution is missing");
  const supportedModels = modelSupport(manifest.modelResolution);
  if (!isRecord(manifest.projectedAgents)) throw new Error("Installed projected agent defaults are missing");
  const rootDefault = rootAndAgents(manifest.modelResolution, manifest.projectedAgents);
  if (!supportedModels.get(rootDefault.model)?.has(rootDefault.reasoning)) throw new Error("Installed root model resolution is missing");
  const agentDefaults = new Map<string, Pair>();
  for (const [name, agent] of Object.entries(manifest.projectedAgents)) {
    if (!isRecord(agent) || typeof agent.model !== "string" || typeof agent.reasoning !== "string"
      || !supportedModels.get(agent.model)?.has(agent.reasoning)) {
      throw new Error(`Agent ${name} has an invalid installed model resolution`);
    }
    agentDefaults.set(name, { model: agent.model, reasoning: agent.reasoning });
  }
  const codeBoundAgents = new Set<string>();
  const advisorAgents = new Map<string, Pair>();
  for (const [name, agent] of Object.entries(manifest.agents)) {
    if (!isRecord(agent)) throw new Error(`Agent ${name} is malformed`);
    const actual = agentDefaults.get(projectedName(name, agent));
    if (!actual || actual.model !== agent.model || actual.reasoning !== agent.reasoning) {
      throw new Error(`Agent ${name} differs from the installed defaults snapshot`);
    }
    if (agent.codeBound === true) codeBoundAgents.add(projectedName(name, agent));
    const advisorRole = ADVISOR_ROLES.get(name);
    if (advisorRole && agent.role === advisorRole && (agent.as === undefined || agent.as === name)
      && agent.source === "codex/agents/" + name + ".md" && agent.sandbox === "read-only" && agent.codeBound !== true
      && name === "blocker-advisor-" + modelFamily(actual.model)) advisorAgents.set(name, actual);
  }
  const entry = manifest.agents[OBSERVATION_ENTRY];
  return { supportedModels, agentDefaults, codeBoundAgents, advisorAgents, observationAgent: isRecord(entry) ? projectedName(OBSERVATION_ENTRY, entry) : null };
}

export function loadPolicy(): DispatchPolicy {
  const snapshot: unknown = JSON.parse(fs.readFileSync(CAPABILITIES_FILE, "utf8"));
  const resolution = isRecord(snapshot) && isRecord(snapshot.modelResolution) ? snapshot.modelResolution : undefined;
  const selectionId = resolution?.schemaVersion === 2 && typeof resolution.selectionId === "string"
    && /^[a-f0-9]{64}$/.test(resolution.selectionId) ? resolution.selectionId : undefined;
  return { ...dispatchPolicy(snapshot), advisorTargetMatches: (name, pair) => installedAdvisorMatches(name, pair, selectionId) };
}

export function validate(payload: unknown, policy: DispatchPolicy): string | null {
  const { observationAgent, supportedModels, agentDefaults, codeBoundAgents } = policy;
  // codex/lib/parity-config.mts registers this guard for Agent|spawn_agent only, so
  // input that does not name its tool is an unclassifiable dispatch.
  if (!isRecord(payload) || typeof payload.tool_name !== "string") {
    return "Malformed hook input; refusing an unclassifiable agent dispatch.";
  }
  if (!DISPATCH_TOOLS.has(payload.tool_name)) return null;
  const input = payload.tool_input;
  if (!isRecord(input)) return "Malformed agent dispatch.";
  // The native V1 spawn schema has fork_context and no task_name.
  const nativeSpawn = payload.hook_event_name === "PreToolUse" && payload.tool_name === "spawn_agent" && !Object.hasOwn(input, "task_name");
  const hasTurns = Object.hasOwn(input, "fork_turns");
  if (nativeSpawn && !hasTurns && !Object.hasOwn(input, "fork_context")
    && typeof input.agent_type === "string" && ADVISOR_ROLES.has(input.agent_type)) return ADVISOR_ISOLATION_REQUIRED;
  const nativeV1 = nativeSpawn && !hasTurns && typeof input.fork_context === "boolean";
  if (!nativeV1 && (typeof input.task_name !== "string" || !input.task_name.trim())) return "Agent dispatch requires task_name.";
  if (typeof input.message !== "string" || !input.message.trim()) return "Agent dispatch requires a bounded message.";
  if (input.agent_type != null && typeof input.agent_type !== "string") return "Malformed agent dispatch: agent_type must be a string.";
  const agent = typeof input.agent_type === "string" ? input.agent_type.trim() : "";
  if (/^blocker-advisor-/i.test(agent)) {
    const issue = advisorIssue(payload, input, agent, policy);
    if (issue) return issue;
  }
  // An installed agent TOML's own model and effort take precedence over spawn
  // arguments, so supplied fields are support-checked, never compared as a pin.
  if (input.model !== undefined && !(typeof input.model === "string" && supportedModels.has(input.model))) return `Unsupported Kherep agent model: ${input.model}`;
  const defaults = agentDefaults.get(agent);
  const overridesModel = input.model !== undefined, overridesEffort = input.reasoning_effort !== undefined;
  // Policy root defaults do not establish the active parent's model or effort:
  // operator configuration and turn overrides can change native inheritance.
  if (!defaults && overridesModel !== overridesEffort) {
    return "Generic agent overrides require both explicit model and reasoning effort.";
  }
  if (defaults || overridesModel) {
    const selectedModel = typeof input.model === "string" ? input.model : defaults!.model;
    const selectedEffort = overridesEffort ? input.reasoning_effort : defaults!.reasoning;
    if (!(typeof selectedEffort === "string" && supportedModels.get(selectedModel)?.has(selectedEffort))) {
      return `Unsupported Kherep reasoning effort: ${selectedEffort}`;
    }
  }
  if (agent === observationAgent) {
    const policy = obsBriefPolicy();
    return policy.observationBriefIssue(input.message, policy.CODEX_NOTHING_TO_FILE);
  }
  // Issue #701. Code-bound by role, or by declaring revision:.
  const codeBound = codeBoundAgents.has(agent);
  const worker = codeBound ? workerBriefPolicy() : optionalWorkerBriefPolicy();
  return worker ? worker.workerBriefIssue(input.message, codeBound) : null;
}

// Issue #505. The revision notice for an observation dispatch that validate
// allows; issue #701, the review notice for a dispatch that is neither code-bound
// nor an observation; null otherwise. A report, not a gate: a missing or older
// installed lib yields no notice and no deny. Issue #731 PR-B: for an allowed
// observation dispatch it also records the brief's measured: positions for the
// payload session_id under the hook's parent directory; without the lib, nothing.
export function advise(payload: unknown, policy: DispatchPolicy, home = path.dirname(import.meta.dirname)): string | null {
  if (validate(payload, policy) !== null || !isRecord(payload) || !DISPATCH_TOOLS.has(payload.tool_name as string)) return null;
  const input = payload.tool_input;
  if (!isRecord(input) || typeof input.message !== "string") return null;
  const agent = typeof input.agent_type === "string" ? input.agent_type.trim() : "";
  if (/^blocker-advisor-/i.test(agent)) {
    const issue = advisorIssue(payload, input, agent, policy);
    if (issue) return issue;
  }
  if (policy.codeBoundAgents.has(agent)) return null;
  if (agent === policy.observationAgent) statePolicy()?.recordBrief(home, payload.session_id, input.message);
  const notice = agent === policy.observationAgent
    ? obsBriefPolicy().observationBriefNotice : optionalWorkerBriefPolicy()?.workerBriefNotice;
  return typeof notice === "function" ? notice(input.message) : null;
}

export function decide(raw: string, readPolicy: () => DispatchPolicy = loadPolicy): string | null {
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch {
    return "Dispatch hook received malformed JSON; refusing an unclassifiable agent dispatch.";
  }
  let policy: DispatchPolicy;
  try { policy = readPolicy(); } catch {
    return "Kherep dispatch policy is unreadable; refusing the agent dispatch.";
  }
  return validate(payload, policy);
}

async function main(): Promise<void> {
  let raw = "";
  let reason: string | null;
  try { raw = (await (await import("./stdin-reader.mts")).readStdinBytes({ maxBytes: null })).toString("utf8"); reason = decide(raw); } catch {
    reason = "Kherep dispatch guard failed unexpectedly; refusing the agent dispatch.";
  }
  if (reason) return deny(reason);
  let notice: string | null = null;
  try { notice = advise(JSON.parse(raw), loadPolicy()); } catch { /* a report is not a gate */ }
  if (notice) report(notice);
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
