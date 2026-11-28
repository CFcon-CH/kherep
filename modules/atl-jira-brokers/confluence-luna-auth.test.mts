import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";

const NOW = 1_800_000_000_000;
const CLIENT = "oaiapp_synthetic";
const DIRECT = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const URLS = {
  issuer: "https://auth.openai.com", authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
  token_endpoint: "https://auth.openai.com/api/accounts/oauth/token", jwks_uri: "https://auth.openai.com/.well-known/jwks.json",
  id_token_signing_alg_values_supported: ["RS256"],
};
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), alg: "RS256", use: "sig", kid: "one" }] };
const tokenPart = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
function signed(nonce: string | null, changes = {}, tamper = false) {
  const payload = tokenPart({
    iss: URLS.issuer, sub: "synthetic-subject", aud: [CLIENT], iat: NOW / 1000 - 60,
    exp: NOW / 1000 + 600, nonce, ...changes,
  });
  const message = `${tokenPart({ alg: "RS256", kid: "one" })}.${payload}`;
  return `${message}.${sign("sha256", Buffer.from(tamper ? message + "x" : message), privateKey).toString("base64url")}`;
}

function fixture() {
  let state: unknown;
  let authorization: URL;
  const endpointCalls: string[] = [];
  const forms: URLSearchParams[] = [];
  const controls = { state: true, callbackClient: CLIENT, scope: DIRECT, jwt: {}, tamper: false, discovery: URLS, refreshes: 0 };
  let lock = Promise.resolve();
  const store = {
    async transaction<T>(action: (tx: { load: () => Promise<unknown>; save: (value: unknown) => Promise<void> }) => Promise<T>): Promise<T> {
      const result = lock.then(() => action({ load: async () => structuredClone(state), save: async (value) => { state = structuredClone(value); } }));
      lock = result.then(() => {}, () => {});
      return result;
    },
  };
  const deps = {
    store, now: () => NOW,
    async callback(open: (redirect: string) => Promise<string> | string) {
      const redirect = "http://127.0.0.1:18455/auth/callback";
      authorization = new URL(await open(redirect));
      const params = new URLSearchParams({ code: "synthetic-code", state: controls.state ? authorization.searchParams.get("state")! : "wrong",
        client_id: controls.callbackClient });
      return { redirect, params };
    },
    fetch: async (url: string | URL | Request, init?: RequestInit) => {
      endpointCalls.push(String(url));
      assert.equal(init?.redirect, "error");
      if (url === "https://auth.openai.com/.well-known/openid-configuration") return Response.json(controls.discovery);
      if (url === URLS.jwks_uri) return Response.json(jwks);
      assert.equal(url, URLS.token_endpoint);
      const form = new URLSearchParams(String(init?.body));
      forms.push(form);
      if (form.get("grant_type") === "refresh_token") {
        controls.refreshes++;
        return Response.json({ access_token: "renewed-access", refresh_token: "renewed-refresh", token_type: "Bearer", expires_in: 3600, scope: DIRECT });
      }
      return Response.json({ access_token: "synthetic-access", refresh_token: "synthetic-refresh", token_type: "Bearer", expires_in: 3600,
        scope: controls.scope, id_token: signed(authorization.searchParams.get("nonce"), controls.jwt, controls.tamper) });
    },
  };
  return { deps, controls, forms, endpointCalls, authorization: () => authorization, state: () => state };
}

test("consent binds a stable host, callback, client, PKCE and validated account", async () => {
  const { authorizeLuna } = await import("./confluence-luna-auth.mts");
  const f = fixture();
  await authorizeLuna(f.deps);
  const first = f.authorization().searchParams;
  assert.equal(f.authorization().origin + f.authorization().pathname, URLS.authorization_endpoint);
  assert.equal(first.get("client_id"), "dynamic_agent_client");
  assert.equal(first.get("agent_name_hint"), "Kherep");
  assert.match(first.get("ext_agent_host_id") ?? "", /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(first.get("scope"), DIRECT);
  assert.equal(first.get("code_challenge_method"), "S256");
  const form = f.forms[0];
  assert.equal(form.get("client_id"), CLIENT);
  assert.equal(form.get("redirect_uri"), first.get("redirect_uri"));
  assert.equal(form.get("resource"), "https://api.openai.com/v1");
  assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), first.get("code_challenge"));
  await authorizeLuna(f.deps);
  const second = f.authorization().searchParams;
  assert.equal(second.get("client_id"), CLIENT);
  assert.equal(second.get("agent_name_hint"), null);
  assert.equal(second.get("ext_agent_host_id"), first.get("ext_agent_host_id"));
  for (const field of ["state", "nonce", "code_challenge"]) assert.notEqual(first.get(field), second.get(field));
  assert.deepEqual(f.endpointCalls, [
    "https://auth.openai.com/.well-known/openid-configuration", URLS.token_endpoint, URLS.jwks_uri,
    "https://auth.openai.com/.well-known/openid-configuration", URLS.token_endpoint, URLS.jwks_uri,
  ]);
});

test("bad state, issuer, audience, nonce, expiry, signature, scope or account never replace a saved session", async () => {
  const { authorizeLuna } = await import("./confluence-luna-auth.mts");
  const f = fixture();
  await authorizeLuna(f.deps);
  const original = structuredClone(f.state());
  for (const [change, reason] of [
    [{ state: false }, /callback state/], [{ callbackClient: "oaiapp_other" }, /client ID/],
    [{ jwt: { iss: "https://example.invalid" } }, /ID token/], [{ jwt: { aud: ["oaiapp_other"] } }, /ID token/],
    [{ jwt: { nonce: "bad" } }, /ID token/], [{ jwt: { exp: NOW / 1000 - 1 } }, /ID token/],
    [{ tamper: true }, /ID token/], [{ scope: "openid" }, /direct usage was not granted/],
    [{ jwt: { sub: "other-subject" } }, /account identity/],
    [{ discovery: { ...URLS, jwks_uri: "https://example.invalid/jwks" } }, /untrusted discovery/],
  ] as const) {
    const before = { ...f.controls };
    Object.assign(f.controls, change);
    const exchanges = f.forms.length;
    await assert.rejects(authorizeLuna(f.deps), reason);
    if ("state" in change || "callbackClient" in change || "discovery" in change) assert.equal(f.forms.length, exchanges);
    assert.deepEqual(f.state(), original);
    Object.assign(f.controls, before);
  }
});

test("near expiry, overlapping accesses share one rotating refresh and keep the issued client's scope", async () => {
  const { authorizeLuna, lunaAccessToken } = await import("./confluence-luna-auth.mts");
  const f = fixture();
  await authorizeLuna(f.deps);
  const deps = { ...f.deps, now: () => NOW + 3590_000 };
  assert.deepEqual(await Promise.all([lunaAccessToken(deps), lunaAccessToken(deps)]), ["renewed-access", "renewed-access"]);
  assert.equal(f.controls.refreshes, 1);
  assert.deepEqual(Object.fromEntries(f.forms[1]), {
    grant_type: "refresh_token", client_id: CLIENT, refresh_token: "synthetic-refresh", resource: "https://api.openai.com/v1",
  });
  assert.match(JSON.stringify(f.state()), /renewed-refresh/);
  assert.doesNotMatch(JSON.stringify(f.state()), /synthetic-refresh/);
});

test("cancelled first consent keeps the stable host identity without a grant", async () => {
  const { authorizeLuna } = await import("./confluence-luna-auth.mts");
  const f = fixture();
  await assert.rejects(authorizeLuna({ ...f.deps, callback: async () => { throw new Error("synthetic cancelled"); } }), /cancelled/);
  const seed = f.state() as { hostId: string; credential?: unknown };
  assert.match(seed.hostId, /^urn:uuid:[a-f0-9-]+$/);
  assert.equal(seed.credential, undefined);
  await authorizeLuna(f.deps);
  assert.equal(f.authorization().searchParams.get("ext_agent_host_id"), seed.hostId);
});

test("browser wait does not block refresh and a refresh keeps the same consent version", async () => {
  const { authorizeLuna, lunaAccessToken } = await import("./confluence-luna-auth.mts");
  const f = fixture();
  await authorizeLuna(f.deps);
  const opened = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const pending = authorizeLuna({ ...f.deps, callback: async open => {
    opened.resolve();
    await resume.promise;
    return f.deps.callback(open);
  } });
  try {
    await opened.promise;
    const access = lunaAccessToken({ ...f.deps, now: () => NOW + 3590_000 });
    assert.equal(await within(access), "renewed-access");
    assert.equal(f.controls.refreshes, 1);
  } finally {
    resume.resolve();
    await pending;
  }
});

for (const initial of ["absent", "same account"]) {
  test("stale browser consent stops before exchange when the " + initial + " grant changes", async () => {
    const { authorizeLuna } = await import("./confluence-luna-auth.mts");
    const f = fixture();
    if (initial === "same account") await authorizeLuna(f.deps);
    const opened = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const pending = authorizeLuna({ ...f.deps, callback: async open => {
      opened.resolve();
      await resume.promise;
      return f.deps.callback(open);
    } });
    void pending.catch(() => {});
    try {
      await opened.promise;
      await within(authorizeLuna(f.deps));
    } finally {
      resume.resolve();
      await assert.rejects(pending, /protected account binding changed/);
    }
    assert.equal(f.forms.length, initial === "absent" ? 1 : 2);
  });
}

function within<T>(value: Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(250);
  return Promise.race([value, new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("synthetic operation blocked by browser wait")), { once: true });
  })]);
}
