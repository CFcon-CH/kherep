import { createHash, createPublicKey, randomBytes, randomUUID, verify, type JsonWebKey } from "node:crypto";

import { checkCodexHttp, CodexTransportError, codexFetch, readCodexJson, record, withCodexDeadline } from "./confluence-codex-http.mts";
import { CODEX_RESPONSES_RESOURCE } from "./confluence-codex-responses.mts";

export const CODEX_CONSENT_COMMAND = "node modules/atl-jira-brokers/confluence-codex-cli.mts consent";

const ISSUER = "https://auth.openai.com";
const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const JWKS = `${ISSUER}/.well-known/jwks.json`;
const REGISTRATION = "dynamic_agent_client";
const DIRECT = "chatgpt.tokens.use.direct";
const TOKEN_TIMEOUT_MS = 20_000;
const SCOPES = `openid profile email offline_access resource.invoke ${DIRECT}`;

interface Credential {
  clientId: string;
  subject: string;
  idToken: string;
  accessToken: string;
  refreshToken: string;
  scope: string;
  expiresAt: number;
}
interface State { hostId: string; credential?: Credential }
export interface CodexGrantTransaction {
  load: () => Promise<unknown>;
  save: (value: unknown) => Promise<void>;
}
export interface CodexGrantStore {
  transaction<T>(action: (tx: CodexGrantTransaction) => Promise<T>, signal?: AbortSignal): Promise<T>;
}
export type CodexConsentCallback = (
  browserUrl: (redirect: string) => string, signal: AbortSignal,
) => Promise<{ redirect: string; params: URLSearchParams }>;
interface AccessDeps { store: CodexGrantStore; fetch?: typeof fetch; now?: () => number }
interface ConsentDeps extends AccessDeps { callback: CodexConsentCallback }

const opaque = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._~+/-]{1,16384}={0,2}$/.test(value);
const clientId = (value: unknown): value is string =>
  typeof value === "string" && /^oaiapp_[A-Za-z0-9_-]{1,200}$/.test(value);
const direct = (value: unknown): value is string =>
  typeof value === "string" && value.split(/\s+/).includes(DIRECT);
const hostId = (value: unknown): value is string =>
  typeof value === "string" && /^urn:uuid:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const subject = (value: unknown): value is string =>
  typeof value === "string" && /^[\x21-\x7e]{1,255}$/.test(value);
const nonce = () => randomBytes(32).toString("base64url");

function storedState(value: unknown): State | undefined {
  if (value === undefined) return undefined;
  const state = record(value);
  const c = record(state.credential);
  if (!hostId(state.hostId) || (state.credential !== undefined && (
    !clientId(c.clientId) || !subject(c.subject) || !opaque(c.idToken) || !opaque(c.accessToken) ||
    !opaque(c.refreshToken) || !direct(c.scope) || !Number.isSafeInteger(c.expiresAt)
  ))) throw new CodexTransportError("Codex authorization: invalid protected state");
  return state as unknown as State;
}

export function codexGrantPresence(value: unknown): "present" | "missing" {
  return storedState(value)?.credential ? "present" : "missing";
}

async function authJson(fetcher: typeof fetch, url: string, init: RequestInit, phase: string): Promise<Record<string, unknown>> {
  const response = await codexFetch(fetcher, url, init, phase);
  await checkCodexHttp(response, phase);
  return record(await readCodexJson(response, 128 * 1024, `${phase}: invalid response`));
}

async function discover(fetcher: typeof fetch, signal: AbortSignal): Promise<void> {
  const document = await authJson(fetcher, `${ISSUER}/.well-known/openid-configuration`, { signal }, "Codex authorization");
  if (document.issuer !== ISSUER || document.authorization_endpoint !== AUTHORIZE || document.token_endpoint !== TOKEN
    || document.jwks_uri !== JWKS || !Array.isArray(document.id_token_signing_alg_values_supported)
    || !document.id_token_signing_alg_values_supported.includes("RS256")) {
    throw new CodexTransportError("Codex authorization: untrusted discovery");
  }
}

function claims(token: string, set: Record<string, unknown>, id: string, expectedNonce: string, access: string, now: number): string {
  const invalid = () => new CodexTransportError("Codex authorization: invalid ID token");
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) throw invalid();
    const [head, body, signature] = parts;
    const decode = (part: string) => record(JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
    const h = decode(head);
    if (h.alg !== "RS256" || typeof h.kid !== "string" || !h.kid || h.crit !== undefined || !Array.isArray(set.keys)) throw invalid();
    const matches = set.keys.map(record).filter((key) => key.kid === h.kid);
    const key = matches[0];
    if (matches.length !== 1 || key.kty !== "RSA" || (key.use !== undefined && key.use !== "sig")
      || (key.alg !== undefined && key.alg !== "RS256")
      || (key.key_ops !== undefined && (!Array.isArray(key.key_ops) || !key.key_ops.includes("verify")))) throw invalid();
    const publicKey = createPublicKey({ key: key as JsonWebKey, format: "jwk" });
    if ((publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
      || !verify("RSA-SHA256", Buffer.from(`${head}.${body}`), publicKey, Buffer.from(signature, "base64url"))) throw invalid();
    const c = decode(body);
    const sec = Math.floor(now / 1000);
    const audienceMatches = c.aud === id || (Array.isArray(c.aud) && c.aud.length === 1 && c.aud[0] === id);
    if (c.iss !== ISSUER || !audienceMatches || (c.azp !== undefined && c.azp !== id) || !subject(c.sub)
      || c.nonce !== expectedNonce || !Number.isSafeInteger(c.exp) || (c.exp as number) <= sec
      || !Number.isSafeInteger(c.iat) || (c.iat as number) > sec + 5 || (c.iat as number) >= (c.exp as number)
      || (c.nbf !== undefined && (!Number.isSafeInteger(c.nbf) || (c.nbf as number) > sec))) throw invalid();
    if (c.at_hash !== undefined && c.at_hash !== createHash("sha256").update(access).digest().subarray(0, 16).toString("base64url")) {
      throw invalid();
    }
    return c.sub;
  } catch {
    throw invalid();
  }
}

async function exchange(fetcher: typeof fetch, form: Record<string, string>, now: () => number, signal: AbortSignal, priorScope?: string) {
  const value = await authJson(fetcher, TOKEN, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ ...form, resource: CODEX_RESPONSES_RESOURCE }), signal,
  }, "Codex token exchange");
  const scope = value.scope === undefined ? priorScope : value.scope;
  if (!direct(scope)) throw new CodexTransportError("Codex authorization: direct usage was not granted");
  if (!opaque(value.access_token) || !opaque(value.refresh_token) || typeof value.token_type !== "string"
    || value.token_type.toLowerCase() !== "bearer" || typeof value.expires_in !== "number" ||
    !Number.isSafeInteger(value.expires_in) || value.expires_in <= 0 || value.expires_in > 86_400) {
    throw new CodexTransportError("Codex token exchange: invalid credentials");
  }
  return {
    accessToken: value.access_token, refreshToken: value.refresh_token, scope,
    expiresAt: now() + value.expires_in * 1000, idToken: value.id_token,
  };
}

export async function authorizeCodexTransport({ store, fetch: fetcher = fetch, now = Date.now, callback }: ConsentDeps): Promise<void> {
  const state = nonce(), verifier = nonce(), expectedNonce = nonce();
  await withCodexDeadline(300_000, "Codex authorization timed out", async signal => {
    const saved = await store.transaction<State>(async tx => {
      const current = storedState(await tx.load());
      if (current) return current;
      const seed = { hostId: `urn:uuid:${randomUUID()}` };
      await tx.save(seed);
      return seed;
    }, signal);
    const { hostId: host, credential: prior } = saved;
    await discover(fetcher, signal);
    let redirect = "";
    const answer = await callback((address) => {
      const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/auth\/callback$/.exec(address)?.[1];
      if (redirect || !port || Number(port) > 65_535 || port === "80") {
        throw new CodexTransportError("Codex authorization: invalid loopback URI");
      }
      redirect = address;
      const url = new URL(AUTHORIZE);
      url.search = new URLSearchParams({
        response_type: "code", client_id: prior?.clientId ?? REGISTRATION, ext_agent_host_id: host,
        ...(!prior && { agent_name_hint: "Kherep" }), redirect_uri: redirect, scope: SCOPES,
        resource: CODEX_RESPONSES_RESOURCE, state, nonce: expectedNonce,
        code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      }).toString();
      return url.href;
    }, signal);
    if (!redirect || answer.redirect !== redirect || answer.params.getAll("state").length !== 1 || answer.params.get("state") !== state) {
      throw new CodexTransportError("Codex authorization: invalid callback state");
    }
    if (answer.params.has("error")) throw new CodexTransportError("Codex authorization: browser declined or returned an error");
    const ids = answer.params.getAll("client_id");
    const id = ids[0] ?? prior?.clientId;
    if (ids.length > 1 || !clientId(id) || (prior && id !== prior.clientId)) throw new CodexTransportError("Codex authorization: invalid callback client ID");
    const codes = answer.params.getAll("code");
    if (codes.length !== 1 || !opaque(codes[0])) throw new CodexTransportError("Codex authorization: invalid callback code");
    await store.transaction(async tx => {
      const current = storedState(await tx.load());
      const credential = current?.credential;
      // Consent replaces the ID token. Refresh preserves it, so it can run during the browser wait.
      if (current?.hostId !== host || credential?.clientId !== prior?.clientId
        || credential?.subject !== prior?.subject || credential?.idToken !== prior?.idToken) {
        throw new CodexTransportError("Codex authorization: protected account binding changed; run consent again");
      }
      const request = AbortSignal.any([signal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]);
      const { idToken, ...tokens } = await exchange(fetcher, {
        grant_type: "authorization_code", client_id: id, code: codes[0], code_verifier: verifier, redirect_uri: redirect,
      }, now, request);
      if (!opaque(idToken)) throw new CodexTransportError("Codex authorization: missing ID token");
      const keys = await authJson(fetcher, JWKS, { signal: request }, "Codex authorization JWKS");
      const account = claims(idToken, keys, id, expectedNonce, tokens.accessToken, now());
      if (prior && account !== prior.subject) throw new CodexTransportError("Codex authorization: account identity did not match");
      request.throwIfAborted();
      await tx.save({ hostId: host, credential: { ...tokens, idToken, clientId: id, subject: account } });
    }, signal);
  });
}

export async function codexAccessToken({ store, fetch: fetcher = fetch, now = Date.now }: AccessDeps, signal?: AbortSignal): Promise<string> {
  return withCodexDeadline(TOKEN_TIMEOUT_MS, "Codex authorization timed out", (deadline) => {
    const request = signal ? AbortSignal.any([deadline, signal]) : deadline;
    return store.transaction(async (tx) => {
      const saved = storedState(await tx.load());
      const c = saved?.credential;
      if (!c) throw new CodexTransportError("Codex authorization: run " + CODEX_CONSENT_COMMAND + " from the Kherep source checkout");
      if (c.expiresAt > now() + 60_000) return c.accessToken;
      const { idToken: _unused, ...tokens } = await exchange(fetcher, {
        grant_type: "refresh_token", client_id: c.clientId, refresh_token: c.refreshToken,
      }, now, request, c.scope);
      // Commit a validated rotating grant even if the inference caller has
      // since canceled. Losing the replacement would invalidate this session.
      await tx.save({ hostId: saved.hostId, credential: { ...c, ...tokens } });
      return tokens.accessToken;
    }, request);
  });
}
