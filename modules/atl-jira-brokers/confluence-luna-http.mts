// Fixed diagnostics only. Provider bodies and credential-bearing URLs stay local.
export class LunaError extends Error {}

export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const SAFE_CODES = new Set([
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
  "refresh_token_invalidated", "refresh_token_reused", "invalid_client", "invalid_request_error",
  "subscription_sharing_unsupported_capability", "subscription_sharing_usage_unavailable",
  "subscription_sharing_invalid_user", "chatpass_v2_scope_not_authorized",
  "chatpass_v2_invalid_authorization_context", "rate_limit_exceeded", "server_error",
  "subscription_sharing_insufficient_credits", "subscription_sharing_usage_limit_reached",
]);

export function safeLunaCode(value: unknown): string {
  return typeof value === "string" && SAFE_CODES.has(value) ? ` (${value})` : "";
}

export function codexModelError(error: unknown, fallback: string): string {
  return error instanceof LunaError ? error.message.replace(/^Luna /, "Codex ") : fallback;
}

export async function checkLunaHttp(response: Response, phase: string): Promise<void> {
  if (response.ok) return;
  const json = record(await readLunaJson(response, 16 * 1024, "").catch(() => null));
  const code = typeof json.error === "string" ? json.error : record(json.error).code;
  throw new LunaError(`${phase}: HTTP ${response.status}${safeLunaCode(code)}`);
}

export async function withLunaDeadline<T>(ms: number, reason: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new LunaError(reason)), ms);
  const expired = new Promise<never>((_, reject) =>
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
  try {
    return await Promise.race([run(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export async function lunaFetch(fetcher: typeof fetch, url: string, init: RequestInit, phase: string): Promise<Response> {
  try {
    const response = await fetcher(url, { ...init, redirect: "error" });
    if (response.redirected || (response.url && response.url !== url)) {
      void response.body?.cancel().catch(() => {});
      throw new LunaError(`${phase}: unexpected redirect`);
    }
    return response;
  } catch (error) {
    init.signal?.throwIfAborted();
    if (error instanceof LunaError) throw error;
    throw new LunaError(`${phase}: network error`);
  }
}

// Bound decoded JSON independently of Content-Length. In-flight native fetches
// are also interrupted by the caller's deadline.
export async function readLunaJson(response: Response, maxBytes: number, reason: string): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new LunaError(reason);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) throw new LunaError(reason);
      chunks.push(part.value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new LunaError(reason);
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function verifyLunaCatalog(fetcher: typeof fetch, url: string, model: string, headers: Record<string, string>, signal: AbortSignal): Promise<void> {
  const phase = "Luna catalog";
  const list = await lunaFetch(fetcher, url, { headers, signal }, phase);
  await checkLunaHttp(list, phase);
  const catalog = record(await readLunaJson(list, 1024 * 1024, "Luna catalog: invalid model catalog"));
  if (!Array.isArray(catalog.models) || !catalog.models.every((item) => {
    const entry = record(item);
    return typeof entry.slug === "string" && entry.slug.length > 0 && typeof entry.visibility === "string";
  })) throw new LunaError("Luna catalog: invalid model catalog");
  if (!catalog.models.some((item) => record(item).slug === model && record(item).visibility === "list")) {
    throw new LunaError("Luna catalog: model is unavailable for this account");
  }
}
