import { createHash } from "node:crypto";
import { checkCodexHttp, CodexTransportError, codexFetch, record, safeCodexCode, verifyCodexCatalog, withCodexDeadline } from "./confluence-codex-http.mts";
import { acceptCodexMetadata, hasDuplicateKeys, observeLifecycleId, requireBoundResponseId, type CodexStreamIdentity } from "./confluence-codex-metadata.mts";

export const LUNA_MODEL = "gpt-6-luna";
export const TERRA_MODEL = "gpt-6.1-terra";
export type CodexTransportModel = typeof LUNA_MODEL | typeof TERRA_MODEL;
export const isCodexTransportModel = (model: unknown): model is CodexTransportModel => model === LUNA_MODEL || model === TERRA_MODEL;
export const CODEX_RESPONSES_RESOURCE = "https://api.openai.com/v1";
const MAX_BODY = 64 * 1024;
const MAX_STREAM = 512 * 1024;
const MAX_ANSWER = 8 * 1024;

export interface CodexResponsesTransport {
  accessToken: (signal: AbortSignal) => Promise<string>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export function codexResponsesRequest(content: string, instruction?: string, model: CodexTransportModel = LUNA_MODEL): string {
  if (!isCodexTransportModel(model)) throw new CodexTransportError("Codex inference: unsupported model");
  const input = instruction ? [{ role: "developer", content: instruction }, { role: "user", content }]
    : [{ role: "user", content }];
  return JSON.stringify({ model, input, store: false, stream: true });
}

export interface CodexCompletion {
  text: string;
  model: CodexTransportModel;
  inputTokens: number | null;
  outputTokens: number | null;
}
type CodexResponsesResult = CodexCompletion & { streamType: "event-stream" | "headerless-event-stream"; reasoningParts: number };

const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

function readOutputText(raw: unknown): string | undefined {
  const part = record(raw);
  if (part.type === "refusal") throw new CodexTransportError("Codex inference: refusal");
  return part.type === "output_text" && typeof part.text === "string" ? part.text : undefined;
}

function complete(event: Record<string, unknown>, identity: CodexStreamIdentity, model: CodexTransportModel): CodexCompletion {
  const response = record(event.response);
  requireBoundResponseId(identity, response.id);
  if (response.status !== "completed" || (response.error !== undefined && response.error !== null)
    || (response.incomplete_details !== undefined && response.incomplete_details !== null)) {
    throw new CodexTransportError("Codex inference: invalid completion status");
  }
  if (response.model !== model) throw new CodexTransportError("Codex inference: unexpected response model");
  if (!Array.isArray(response.output)) throw new CodexTransportError("Codex inference: missing completed output");
  let text: string | undefined;
  for (const raw of response.output) {
    const output = record(raw);
    if (output.type === "reasoning") continue;
    if (output.type !== "message" || output.role !== "assistant" || output.status !== "completed"
      || !Array.isArray(output.content) || output.content.length !== 1 || text !== undefined) {
      throw new CodexTransportError("Codex inference: unsupported output");
    }
    text = readOutputText(output.content[0]);
    if (text === undefined) throw new CodexTransportError("Codex inference: unsupported output");
  }
  if (!text || Buffer.byteLength(text) > MAX_ANSWER) throw new CodexTransportError("Codex inference: invalid output size");
  const usage = record(response.usage);
  return { text, model, inputTokens: number(usage.input_tokens), outputTokens: number(usage.output_tokens) };
}

const LIFECYCLE_EVENTS = new Set(["response.created", "response.in_progress", "response.queued"]);
const NONTERMINAL = new Set([
  "response.output_text.delta", "response.output_text.done", "response.output_text.annotation.added",
  "response.reasoning_text.delta", "response.reasoning_text.done",
  "response.reasoning_summary_text.delta", "response.reasoning_summary_text.done",
  "response.reasoning_summary_part.added", "response.reasoning_summary_part.done",
]);
const ITEM_EVENTS = new Set(["response.output_item.added", "response.output_item.done"]);
const PART_EVENTS = new Set(["response.content_part.added", "response.content_part.done"]);
const KNOWN_UNSUPPORTED = new Set([
  "response.compaction.compacting", "response.function_call_arguments.delta", "response.function_call_arguments.done",
  "response.web_search_call.in_progress", "response.web_search_call.searching", "response.web_search_call.completed",
  "response.file_search_call.in_progress", "response.file_search_call.searching", "response.file_search_call.completed",
  "response.code_interpreter_call.in_progress", "response.code_interpreter_call.interpreting", "response.code_interpreter_call.completed",
  "response.mcp_call.in_progress", "response.mcp_call.failed", "response.mcp_call.completed",
]);
const ITEM_TYPES = new Set(["message", "reasoning", "function_call", "custom_tool_call", "web_search_call", "file_search_call",
  "computer_call", "mcp_call", "mcp_list_tools", "mcp_approval_request", "code_interpreter_call", "image_generation_call"]);
const PART_TYPES = new Set(["output_text", "refusal", "reasoning_text"]);

function shapeDiagnostic(field: "item" | "part", value: unknown, names: Set<string>): string {
  const shape = record(value);
  const type = shape.type;
  const label = typeof type === "string" && names.has(type) ? type : type === undefined ? "missing" : "other";
  return `, ${field}_type=${label}, role=${Object.hasOwn(shape, "role") ? "present" : "absent"}`;
}

function permittedItem(item: Record<string, unknown>): boolean {
  if (item.type === "reasoning") return true;
  if (item.type !== "message" || item.role !== "assistant") return false;
  return item.content === undefined || (Array.isArray(item.content)
    && item.content.every((part) => readOutputText(part) !== undefined));
}

function responseEvent(data: string[], name: string, ordinal: number, identity: CodexStreamIdentity, model: CodexTransportModel): CodexCompletion | "reasoning-part" | undefined {
  const payload = data.join("\n");
  let event: Record<string, unknown>;
  try {
    event = record(JSON.parse(payload));
  } catch {
    throw new CodexTransportError("Codex inference: malformed stream event");
  }
  const type = event.type;
  if (typeof type !== "string" || (name && name !== type) || hasDuplicateKeys(payload)) {
    throw new CodexTransportError("Codex inference: malformed stream event");
  }
  if (type === "response.completed") return complete(event, identity, model);
  if (type === "response.failed" || type === "response.incomplete" || type === "error") {
    throw new CodexTransportError(`Codex inference: ${type}${safeCodexCode(event.code ?? record(record(event.response).error).code)}`);
  }
  if (type.startsWith("response.refusal.")) throw new CodexTransportError("Codex inference: refusal");
  if (LIFECYCLE_EVENTS.has(type)) {
    const { id, output, model: echoedModel } = record(event.response);
    if (echoedModel !== undefined && echoedModel !== model) throw new CodexTransportError("Codex inference: unexpected response model");
    observeLifecycleId(identity, id);
    if (output !== undefined && (!Array.isArray(output) || output.some((item) => !permittedItem(record(item))))) {
      throw new CodexTransportError(`Codex inference: unsupported lifecycle output (event=${type}, ordinal=${ordinal})`);
    }
    return;
  }
  if (NONTERMINAL.has(type)) return;
  if (type === "response.metadata" && acceptCodexMetadata(event, model, identity)) return;
  let detail = "", label = type.startsWith("response.") ? "response-extension" : "unknown";
  if (ITEM_EVENTS.has(type)) {
    const item = record(event.item);
    if (permittedItem(item)) return;
    label = type;
    detail = shapeDiagnostic("item", item, ITEM_TYPES);
  } else if (PART_EVENTS.has(type)) {
    const part = record(event.part);
    if (part.type === "refusal") throw new CodexTransportError("Codex inference: refusal");
    if (part.type === "output_text") return;
    if (part.type === "reasoning_text" && typeof part.text === "string") return "reasoning-part";
    label = type;
    detail = shapeDiagnostic("part", part, PART_TYPES);
  } else if (KNOWN_UNSUPPORTED.has(type)) {
    label = type;
  }
  throw new CodexTransportError(`Codex inference: unsupported output event (event=${label}, ordinal=${ordinal}${detail})`);
}

function streamType(response: Response): "event-stream" | "missing" | "json" | "html" | "other" {
  const mime = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (mime === undefined) return "missing";
  if (mime === "text/event-stream") return "event-stream";
  if (mime === "application/json" || mime.endsWith("+json")) return "json";
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  return "other";
}

async function readCompletion(response: Response, signal: AbortSignal, model: CodexTransportModel): Promise<CodexResponsesResult> {
  const echoedModel = response.headers.get("openai-model");
  if (echoedModel !== null && echoedModel !== model) {
    void response.body?.cancel().catch(() => {});
    throw new CodexTransportError("Codex inference: unexpected response model");
  }
  const type = streamType(response);
  if ((type !== "event-stream" && type !== "missing") || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new CodexTransportError(`Codex inference: expected an event stream (HTTP ${response.status}, content-type=${type}, body=${response.body ? "present" : "absent"})`);
  }
  const reader = response.body.getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", name = "";
  let lines: string[] = [], size = 0, skipLf = false;
  let ordinal = 0, reasoningParts = 0;
  const identity: CodexStreamIdentity = {};
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_STREAM) throw new CodexTransportError("Codex inference: stream size limit");
      let chunk = decoder.decode(part.value, { stream: true });
      if (!chunk) continue;
      if (skipLf && chunk[0] === "\n") chunk = chunk.slice(1);
      skipLf = false;
      const delimiter = /\r\n|[\r\n]/g;
      let offset = 0;
      for (let found = delimiter.exec(chunk); found; found = delimiter.exec(chunk)) {
        const line = pending + chunk.slice(offset, found.index);
        pending = "";
        offset = delimiter.lastIndex;
        skipLf = offset === chunk.length && found[0] === "\r";
        if (!line) {
          if (lines.length) {
            const result = responseEvent(lines, name, ++ordinal, identity, model);
            if (result === "reasoning-part") reasoningParts++;
            else if (result) {
              return { ...result, streamType: type === "missing" ? "headerless-event-stream" : "event-stream", reasoningParts };
            }
          }
          lines = [];
          name = "";
        } else if (line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /, ""));
        else if (line.startsWith("event:")) name = line.slice(6).replace(/^ /, "");
      }
      pending += chunk.slice(offset);
    }
    decoder.decode();
    throw new CodexTransportError("Codex inference: stream ended before completion");
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof CodexTransportError) throw error;
    if (error instanceof TypeError && (error as NodeJS.ErrnoException).code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw new CodexTransportError("Codex inference: malformed stream encoding");
    }
    throw new CodexTransportError("Codex inference: stream interrupted");
  } finally {
    signal.removeEventListener("abort", abort);
    abort();
    reader.releaseLock();
  }
}

export function inferCodexResponses(body: string, transport: CodexResponsesTransport): Promise<CodexResponsesResult>;
export function inferCodexResponses<T>(body: string, transport: CodexResponsesTransport,
  reuse: (grantBinding: string) => Promise<T | undefined>): Promise<CodexResponsesResult | T>;
export async function inferCodexResponses<T>(body: string, transport: CodexResponsesTransport,
  reuse?: (grantBinding: string) => Promise<T | undefined>): Promise<CodexResponsesResult | T> {
  if (Buffer.byteLength(body) > MAX_BODY) throw new CodexTransportError("Codex inference: request size limit");
  let payload: Record<string, unknown>;
  try { payload = record(JSON.parse(body)); } catch { throw new CodexTransportError("Codex inference: invalid request"); }
  const { model, input } = payload;
  if (!isCodexTransportModel(model)) throw new CodexTransportError("Codex inference: unsupported model");
  const content = Array.isArray(input) ? record(input.at(-1)).content : undefined;
  const instruction = Array.isArray(input) && input.length === 2 ? record(input[0]).content : undefined;
  if (typeof content !== "string" || (instruction !== undefined && typeof instruction !== "string")
    || body !== codexResponsesRequest(content, instruction, model)) throw new CodexTransportError("Codex inference: invalid request");
  const fetcher = transport.fetch ?? fetch;
  return withCodexDeadline(transport.timeoutMs ?? 44_000, "Codex request timed out", async (signal) => {
    const token = await transport.accessToken(signal);
    signal.throwIfAborted();
    const headers = { authorization: `Bearer ${token}` };
    await verifyCodexCatalog(fetcher, `${CODEX_RESPONSES_RESOURCE}/models`, model, headers, signal);
    signal.throwIfAborted();
    const cached = await reuse?.(createHash("sha256").update(token).digest("hex"));
    signal.throwIfAborted();
    if (cached !== undefined) return cached;
    const response = await codexFetch(fetcher, `${CODEX_RESPONSES_RESOURCE}/responses`, {
      method: "POST", headers: { ...headers, accept: "text/event-stream", "content-type": "application/json" }, body, signal,
    }, "Codex inference");
    await checkCodexHttp(response, "Codex inference");
    return readCompletion(response, signal, model);
  });
}
