// The Codex consent's remaining refusals: every ID token header, key and claim
// check, malformed callbacks, a token answer without scope or ID token, the
// protected state's shape, and the access token without a refresh. Synthetic
// keys, tokens and a scripted endpoint only; no network.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import test from "node:test";

import { authorizeCodexTransport, codexAccessToken, codexGrantPresence } from "./confluence-codex-auth.mts";

const NOW = 1_800_000_000_000, SEC = NOW / 1000;
const ISSUER = "https://auth.openai.com", JWKS = `${ISSUER}/.well-known/jwks.json`, CLIENT = "oaiapp_synthetic";
const DIRECT = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const DISCOVERY = { issuer: ISSUER, authorization_endpoint: `${ISSUER}/api/accounts/authorize`, token_endpoint: `${ISSUER}/api/accounts/oauth/token`,
  jwks_uri: JWKS, id_token_signing_alg_values_supported: ["RS256"] };
const strong = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = (extra: object = {}) => ({ ...strong.publicKey.export({ format: "jwk" }), kid: "one", ...extra });
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const atHash = createHash("sha256").update("synthetic-access").digest().subarray(0, 16).toString("base64url");

function idToken(nonce: string, o: { header?: object; claims?: object } = {}): string {
  const head = part({ alg: "RS256", kid: "one", ...o.header });
  const body = part({ iss: ISSUER, sub: "synthetic-subject", aud: [CLIENT], iat: SEC - 60, exp: SEC + 600, nonce, ...o.claims });
  return `${head}.${body}.${sign("sha256", Buffer.from(`${head}.${body}`), strong.privateKey).toString("base64url")}`;
}

interface Controls {
  token?: (nonce: string) => unknown;
  jwks?: unknown;
  answer?: Record<string, unknown>;
  params?: (state: string) => URLSearchParams;
  redirect?: string;
}

function fixture() {
  let saved: unknown;
  let exchanges = 0;
  const store = { async transaction<T>(action: (tx: { load: () => Promise<unknown>; save: (value: unknown) => Promise<void> }) => Promise<T>) {
    return action({ load: async () => structuredClone(saved), save: async (value) => { saved = structuredClone(value); } });
  } };
  const deps = (c: Controls = {}) => {
    let authorization: URL | undefined;
    return {
      store, now: () => NOW,
      async callback(open: (redirect: string) => string) {
        const redirect = "http://127.0.0.1:18455/auth/callback";
        authorization = new URL(open(redirect));
        const state = authorization.searchParams.get("state")!;
        return { redirect: c.redirect ?? redirect, params: c.params?.(state) ?? new URLSearchParams({ code: "synthetic-code", state, client_id: CLIENT }) };
      },
      fetch: async (url: string | URL | Request, init?: RequestInit) => {
        if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json(DISCOVERY);
        if (url === JWKS) return Response.json(c.jwks ?? { keys: [jwk()] });
        exchanges++;
        const form = new URLSearchParams(String(init?.body));
        const nonce = authorization?.searchParams.get("nonce") ?? "";
        const id = form.get("grant_type") === "authorization_code" ? { id_token: (c.token ?? idToken)(nonce) } : {};
        return Response.json({ access_token: "synthetic-access", refresh_token: "synthetic-refresh", token_type: "Bearer", expires_in: 3600,
          scope: DIRECT, ...id, ...c.answer });
      },
    };
  };
  return { deps, saved: () => saved as { hostId: string; credential?: Record<string, unknown> } | undefined, exchanges: () => exchanges };
}

test("every ID token header, key and claim check refuses, and no grant is saved", async () => {
  const f = fixture();
  const claims = (value: object) => (nonce: string) => idToken(nonce, { claims: value });
  const header = (value: object) => (nonce: string) => idToken(nonce, { header: value });
  const keys = (value: unknown) => ({ jwks: value });
  for (const controls of [
    { token: () => "abc.def" }, { token: () => "a+b.c.d" }, { token: () => `${part({ alg: "RS256" }).slice(1)}x.e30.e30` },
    { token: header({ alg: "HS256" }) }, { token: header({ kid: undefined }) }, { token: header({ kid: "" }) }, { token: header({ crit: ["b64"] }) },
    keys({ keys: {} }), keys({ keys: [jwk(), jwk()] }), keys({ keys: [] }), keys({ keys: [jwk({ kty: "EC" })] }),
    keys({ keys: [jwk({ use: "enc" })] }), keys({ keys: [jwk({ alg: "RS512" })] }),
    keys({ keys: [jwk({ key_ops: "verify" })] }), keys({ keys: [jwk({ key_ops: ["sign"] })] }),
    { token: claims({ aud: [CLIENT, "oaiapp_other"] }) }, { token: claims({ aud: "oaiapp_other" }) }, { token: claims({ azp: "oaiapp_other" }) },
    { token: claims({ sub: "has space" }) }, { token: claims({ exp: SEC + 0.5 }) }, { token: claims({ iat: undefined }) },
    { token: claims({ iat: SEC + 60 }) }, { token: claims({ iat: SEC + 4, exp: SEC + 3 }) }, { token: claims({ nbf: 1.5 }) },
    { token: claims({ nbf: SEC + 60 }) }, { token: claims({ at_hash: "AAAAAAAAAAAAAAAAAAAAAA" }) },
  ] as Controls[]) {
    await assert.rejects(authorizeCodexTransport(f.deps(controls)), /Codex authorization: invalid ID token/, JSON.stringify(controls.jwks ?? controls.token?.("n")));
    assert.equal(f.saved()?.credential, undefined);
  }
});

test("a reported modulus below the minimum refuses an otherwise valid token without saving a grant", async (t) => {
  const f = fixture();
  assert.equal(strong.publicKey.asymmetricKeyDetails?.modulusLength, 2048);
  let owner = Object.getPrototypeOf(strong.publicKey) as KeyObject | null;
  while (owner && !Object.getOwnPropertyDescriptor(owner, "asymmetricKeyDetails")) {
    owner = Object.getPrototypeOf(owner) as KeyObject | null;
  }
  assert.ok(owner);
  const detailsGetter = Object.getOwnPropertyDescriptor(owner, "asymmetricKeyDetails")?.get;
  assert.ok(detailsGetter);
  const metadata = t.mock.getter(owner, "asymmetricKeyDetails", function (this: KeyObject) {
    const details = detailsGetter.call(this) as KeyObject["asymmetricKeyDetails"];
    return this.type === "public" && this.equals(strong.publicKey) ? { ...details, modulusLength: 2047 } : details;
  });
  try {
    await assert.rejects(authorizeCodexTransport(f.deps()), /Codex authorization: invalid ID token/);
    assert.equal(f.saved()?.credential, undefined);
    assert.equal(metadata.mock.callCount(), 1);
  } finally {
    metadata.mock.restore();
  }
  await authorizeCodexTransport(f.deps());
  assert.equal(f.saved()?.credential?.subject, "synthetic-subject");
});

test("a token with every optional claim and key field valid binds the account", async () => {
  const f = fixture();
  const controls = {
    jwks: { keys: [jwk({ use: "sig", alg: "RS256", key_ops: ["verify"] }), jwk({ kid: "two" })] },
    token: (nonce: string) => idToken(nonce, { claims: { aud: CLIENT, azp: CLIENT, nbf: SEC - 10, at_hash: atHash } }),
  };
  await authorizeCodexTransport(f.deps(controls));
  assert.equal(f.saved()?.credential?.subject, "synthetic-subject");
  // With a saved grant the callback may omit the client: the issued one is used.
  await authorizeCodexTransport(f.deps({ ...controls, params: (state) => new URLSearchParams({ code: "second-code", state }) }));
  assert.equal(f.saved()?.credential?.clientId, CLIENT);
});

test("malformed callbacks are refused before any token exchange", async () => {
  const f = fixture();
  const params = (value: Record<string, string | string[]>) => (state: string) => {
    const out = new URLSearchParams();
    for (const [name, values] of Object.entries({ state, ...value })) for (const one of [values].flat()) out.append(name, one);
    return out;
  };
  for (const [controls, reason] of [
    [{ redirect: "http://127.0.0.1:18456/auth/callback" }, /invalid callback state/],
    [{ params: (state: string) => new URLSearchParams([["state", state], ["state", state], ["code", "c"], ["client_id", CLIENT]]) }, /invalid callback state/],
    [{ params: params({ error: "access_denied", code: "c", client_id: CLIENT }) }, /browser declined/],
    [{ params: params({ code: "c", client_id: [CLIENT, CLIENT] }) }, /invalid callback client ID/],
    [{ params: params({ code: "c" }) }, /invalid callback client ID/],
    [{ params: params({ code: ["c", "d"], client_id: CLIENT }) }, /invalid callback code/],
    [{ params: params({ code: "has space", client_id: CLIENT }) }, /invalid callback code/],
  ] as [Controls, RegExp][]) await assert.rejects(authorizeCodexTransport(f.deps(controls)), reason);
  await assert.rejects(authorizeCodexTransport({ ...f.deps(), callback: async () => ({ redirect: "", params: new URLSearchParams() }) }),
    /invalid callback state/, "a callback that never built the browser URL");
  assert.equal(f.exchanges(), 0);
});

test("a consent answer without scope or without an ID token is refused", async () => {
  const f = fixture();
  await assert.rejects(authorizeCodexTransport(f.deps({ answer: { scope: undefined } })), /direct usage was not granted/);
  await assert.rejects(authorizeCodexTransport(f.deps({ token: () => undefined })), /missing ID token/);
  assert.equal(f.saved()?.credential, undefined);
});

test("the protected state: absent, seeded, granted, or refused when any field is malformed", () => {
  const hostId = "urn:uuid:01234567-89ab-cdef-0123-456789abcdef";
  const credential = { clientId: CLIENT, subject: "s", idToken: "i", accessToken: "a", refreshToken: "r", scope: DIRECT, expiresAt: NOW };
  assert.equal(codexGrantPresence(undefined), "missing");
  assert.equal(codexGrantPresence({ hostId }), "missing");
  assert.equal(codexGrantPresence({ hostId, credential }), "present");
  for (const bad of [null, { hostId: "urn:uuid:x" }, { hostId, credential: null }, { hostId, credential: { ...credential, clientId: "other" } },
    { hostId, credential: { ...credential, subject: "" } }, { hostId, credential: { ...credential, idToken: "a b" } },
    { hostId, credential: { ...credential, accessToken: "" } }, { hostId, credential: { ...credential, refreshToken: 7 } },
    { hostId, credential: { ...credential, scope: "openid" } }, { hostId, credential: { ...credential, expiresAt: 1.5 } }]) {
    assert.throws(() => codexGrantPresence(bad), /invalid protected state/, JSON.stringify(bad));
  }
});

test("access: no grant asks for consent; a fresh token is returned as is; a refresh without scope keeps the granted one", async () => {
  const f = fixture();
  await assert.rejects(codexAccessToken(f.deps()), /run node modules\/atl-jira-brokers\/confluence-codex-cli\.mts consent/);
  await authorizeCodexTransport(f.deps());
  const before = f.exchanges();
  assert.equal(await codexAccessToken(f.deps(), new AbortController().signal), "synthetic-access");
  assert.equal(f.exchanges(), before, "no refresh while the token is fresh");
  const renewed = { ...f.deps({ answer: { scope: undefined, access_token: "renewed-access" } }), now: () => NOW + 3590_000 };
  assert.equal(await codexAccessToken(renewed), "renewed-access");
  assert.equal(f.saved()?.credential?.scope, DIRECT);
});
