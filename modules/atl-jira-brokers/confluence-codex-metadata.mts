import { CodexTransportError, record } from "./confluence-codex-http.mts";

// A null lifecycle ID records conflicting or malformed identity evidence.
export type CodexStreamIdentity = { lifecycleId?: string | null; metadataBound?: boolean };

export function observeLifecycleId(identity: CodexStreamIdentity, id: unknown): void {
  if (identity.metadataBound) {
    requireBoundResponseId(identity, id);
    return;
  }
  if (id === undefined) return;
  if (typeof id !== "string" || !id.trim() || (identity.lifecycleId !== undefined && identity.lifecycleId !== id)) {
    identity.lifecycleId = null;
  } else {
    identity.lifecycleId = id;
  }
}

export function requireBoundResponseId(identity: CodexStreamIdentity, id: unknown): void {
  if (identity.metadataBound && id !== identity.lifecycleId) {
    throw new CodexTransportError("Codex inference: response ID mismatch");
  }
}

const SAFETY_MARKERS = new Set(["safety_block", "safety_recourse", "final_answer_moderation"]);
const UNSAFE_ITEM_TYPES = new Set([
  "refusal", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output",
  "web_search_call", "file_search_call", "computer_call", "computer_call_output", "code_interpreter_call",
  "image_generation_call", "mcp_call", "mcp_list_tools", "mcp_approval_request", "mcp_approval_response",
  "local_shell_call", "local_shell_call_output", "shell_call", "shell_call_output",
  "apply_patch_call", "apply_patch_call_output", "tool_search_call", "tool_search_output",
  "program", "program_output", "additional_tools",
]);

// JSON.parse already validated the frame, but it keeps only the last value for each key.
export function hasDuplicateKeys(payload: string): boolean {
  const scopes: (Set<string> | null)[] = [];
  for (const [token, name, colon] of payload.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}[\]]/g)) {
    if (token === "{") scopes.push(new Set());
    else if (token === "[") scopes.push(null);
    else if (token === "}" || token === "]") scopes.pop();
    else if (colon) {
      const keys = scopes.at(-1);
      const key: string = JSON.parse(name);
      if (keys?.has(key)) return true;
      keys?.add(key);
    }
  }
  return false;
}

function hasSafetySignal(advisory: object): boolean {
  const pending = [advisory];
  for (let node = pending.pop(); node; node = pending.pop()) {
    for (const [key, value] of Object.entries(node)) {
      if (SAFETY_MARKERS.has(key)) return true;
      if (key === "type" && (SAFETY_MARKERS.has(value) || UNSAFE_ITEM_TYPES.has(value))) return true;
      if (key === "role" && value === "tool") return true;
      if (value !== null && typeof value === "object") pending.push(value);
    }
  }
  return false;
}

export function acceptCodexMetadata(event: Record<string, unknown>, model: string, identity: CodexStreamIdentity): boolean {
  if (Object.keys(event).length === 2 && Object.hasOwn(event, "headers")) {
    const headers = record(event.headers);
    return Object.keys(headers).length === 1 && Object.hasOwn(headers, "openai-model")
      && headers["openai-model"] === model;
  }

  const { metadata, response_id: id, sequence_number: sequence } = event;
  if (Object.keys(event).length !== 4 || typeof identity.lifecycleId !== "string" || id !== identity.lifecycleId
    || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0
    || metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return false;

  const keys = Object.keys(metadata);
  const recommendation = record(metadata).openai_verification_recommendation;
  const emptyMetadata = keys.length === 0;
  const emptyVerification = keys.length === 1 && keys[0] === "openai_verification_recommendation"
    && Array.isArray(recommendation) && recommendation.length === 0;
  const advisory = record(metadata).openai_chatgpt_moderation_metadata;
  const advisoryModeration = keys.length === 1 && keys[0] === "openai_chatgpt_moderation_metadata"
    && advisory !== null && typeof advisory === "object" && !Array.isArray(advisory)
    && !hasSafetySignal(advisory);
  if (!emptyMetadata && !emptyVerification && !advisoryModeration) return false;
  identity.metadataBound = true;
  return true;
}
