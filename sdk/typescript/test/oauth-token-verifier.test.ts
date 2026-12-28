import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, expect, test, vi } from "vitest";
import { OAuthTokenVerifier, type OAuthTokenConfig } from "../src/internal/oauth-token-verifier.js";

const now = 1_800_000_000;
const clientId = "https://client.example/mcp-client";
const opaqueToken = "opaque~token+/==";
const config: OAuthTokenConfig = {
  issuer: "https://issuer.example/realm",
  resource: "https://books.example/mcp",
  jwksUri: "https://issuer.example/realm/jwks",
  introspectionEndpoint: "https://issuer.example/access-token-status",
  clientId: "sdk@project",
  profile: "production",
  format: "jwt",
  clientSecret: async () => "form:secret +%",
};
const claims = {
  iss: config.issuer,
  aud: config.resource,
  sub: "member",
  client_id: clientId,
  jti: "token-1",
  iat: now - 100,
  exp: now + 100,
  scope: "read write",
};
const active = { ...claims, active: true, token_type: "BeArEr", scope: "read", exp: now + 90 };
const { publicKey, privateKey } = await generateKeyPair("RS256");
const keys = { keys: [{ ...(await exportJWK(publicKey)), kid: "kid", alg: "RS256", use: "sig" }] };

const signal = () => new AbortController().signal;
const verifier = (options: Partial<OAuthTokenConfig> = {}, lifetime?: AbortSignal) =>
  new OAuthTokenVerifier({ ...config, ...options }, () => now * 1000, lifetime);
const mint = (changes: Record<string, unknown> = {}, typ = "at+jwt") =>
  new SignJWT({ ...claims, ...changes })
    .setProtectedHeader({ alg: "RS256", kid: "kid", typ })
    .sign(privateKey);
const serve = (body: () => Response = () => Response.json(active)) => {
  const fetcher = vi.fn<(url: string, request: RequestInit) => Promise<Response>>(async (url) => {
    if (url === config.jwksUri) return Response.json(keys);
    if (url === config.introspectionEndpoint) return body();
    throw new Error("unexpected request");
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
};

afterEach(() => vi.unstubAllGlobals());

const fixture = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/oauth-resource.json", import.meta.url), "utf8"),
) as {
  issuer: string;
  resource: string;
  clientId: string;
  now: number;
  active: Record<string, unknown>;
  cases: { name: string; claims: Record<string, unknown>; result: string }[];
};
test.each(fixture.cases)("resource contract $name", async ({ claims, result }) => {
  serve(() => Response.json({ ...fixture.active, ...claims }));
  const tokens = new OAuthTokenVerifier(
    { ...config, issuer: fixture.issuer, resource: fixture.resource, format: "opaque" },
    () => fixture.now * 1000,
  );
  const outcome = await tokens.verify(opaqueToken, signal()).then(
    ({ clientId, subject }) => ({ clientId, subject }),
    (error: unknown) => error,
  );
  expect(outcome).toMatchObject(
    result === "ok"
      ? { clientId: fixture.clientId, subject: fixture.active.sub }
      : { code: result },
  );
});

test("verified signed claims are capped by fresh authenticated introspection", async () => {
  let live: Record<string, unknown> = { ...active, aud: [config.resource], jti: undefined };
  const fetcher = serve(() => Response.json(live));
  const raw = await mint({}, "Application/AT+JWT");
  const tokens = verifier();

  const proof = await tokens.verify(raw, signal());
  expect(proof).toEqual({
    subject: "member",
    clientId,
    tokenId: "token-1",
    grantedScopes: ["read"],
    expiresAt: (now + 90) * 1000,
  });
  expect(Object.isFrozen(proof)).toBe(true);
  expect(Object.isFrozen(proof.grantedScopes)).toBe(true);
  const [endpoint, request] = fetcher.mock.calls[1]!;
  expect(endpoint).toBe(config.introspectionEndpoint);
  expect(request).toMatchObject({ method: "POST", redirect: "error" });
  const headers = new Headers(request.headers);
  const authorization = headers.get("authorization")!;
  expect(authorization.startsWith("Basic ")).toBe(true);
  expect(Buffer.from(authorization.slice(6), "base64").toString()).toBe(
    "sdk%40project:form%3Asecret+%2B%25",
  );
  expect(new URLSearchParams(request.body as URLSearchParams).get("token")).toBe(raw);
  expect(new URLSearchParams(request.body as URLSearchParams).get("token_type_hint")).toBe(
    "access_token",
  );

  live = { active: false };
  await expect(tokens.verify(raw, signal())).rejects.toMatchObject({ code: "unauthenticated" });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    config.jwksUri,
    config.introspectionEndpoint,
    config.introspectionEndpoint,
  ]);
});

test("JWT access claims and type are required before submitting a token for introspection", async () => {
  const fetcher = serve();
  const tokens = verifier();
  for (const [changes, typ] of [
    [{}, "JWT"],
    [{ aud: ["https://elsewhere.example", config.resource] }, "at+jwt"],
    [{ aud: [config.resource, config.resource] }, "at+jwt"],
    [{ client_id: undefined }, "at+jwt"],
    [{ jti: undefined }, "at+jwt"],
    [{ nonce: null }, "at+jwt"],
    [{ cnf: {} }, "at+jwt"],
    [{ act: {} }, "at+jwt"],
    [{ authorization_details: [] }, "at+jwt"],
    [{ azp: "different" }, "at+jwt"],
    [{ token_use: "id" }, "at+jwt"],
    [{ exp: now }, "at+jwt"],
    [{ scope: "read  write" }, "at+jwt"],
  ] as const) {
    await expect(tokens.verify(await mint(changes, typ), signal())).rejects.toMatchObject({
      code: "unauthenticated",
    });
  }
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([config.jwksUri]);
});

test("changed live claims and expanded live scopes deny JWTs", async () => {
  let live = {};
  serve(() => Response.json(live));
  const raw = await mint();
  const tokens = verifier();
  for (const changes of [
    { iss: "https://other-issuer.example" },
    { aud: config.resource + "/" },
    { sub: "another-member" },
    { client_id: "another-client" },
    { jti: "another-token" },
    { exp: now + 101 },
    { exp: now },
    { iat: now + 1 },
    { nbf: now + 1 },
    { token_type: "DPoP" },
    { scope: "read elevated" },
    { act: {} },
    { token_use: "refresh" },
  ]) {
    live = { ...active, ...changes };
    await expect(tokens.verify(raw, signal())).rejects.toMatchObject({ code: "unauthenticated" });
  }
});

test("opaque verification requires explicit configuration and uses only live access-token evidence", async () => {
  const fetcher = serve(() =>
    Response.json({ ...active, jti: undefined, scope: undefined, token_use: "access_token" }),
  );
  const opaque = verifier({ format: "opaque", jwksUri: "" });
  await expect(opaque.verify(await mint(), signal())).rejects.toMatchObject({
    code: "unauthenticated",
  });
  await expect(opaque.verify(opaqueToken + "\n", signal())).rejects.toMatchObject({
    code: "unauthenticated",
  });
  await expect(verifier().verify(opaqueToken, signal())).rejects.toMatchObject({
    code: "unauthenticated",
  });
  expect(fetcher).not.toHaveBeenCalled();
  await expect(opaque.verify(opaqueToken, signal())).resolves.toEqual({
    subject: "member",
    clientId,
    tokenId: "",
    grantedScopes: [],
    expiresAt: (now + 90) * 1000,
  });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([config.introspectionEndpoint]);
});

test("malformed provider responses and transport errors fail closed", async () => {
  const tokens = verifier({ format: "opaque" });
  for (const body of [
    () => Response.json({ ...active, active: "true" }),
    () => Response.json({ ...active, exp: "1700000000" }),
    () => Response.json({ ...active, client_id: undefined }),
    () => Response.json({ ...active, scope: "read\nwrite" }),
    () => new Response('{"active":false,"active":true}'),
    () => new Response('{"active":true,"value":"\\ud800"}'),
    () => new Response(Uint8Array.of(255)),
    () => new Response(" ".repeat(65537)),
    () => new Response("private provider details", { status: 401 }),
    () => {
      throw new Error("private provider details");
    },
  ]) {
    serve(body);
    await expect(tokens.verify(opaqueToken, signal())).rejects.toThrow(/^unavailable$/);
  }
});

test("cancels an unresponsive credential callback without dispatching an introspection request", async () => {
  const fetcher = serve();
  const lifetime = new AbortController();
  let started!: () => void;
  const initiated = new Promise<void>((resolve) => {
    started = resolve;
  });
  const tokens = verifier(
    {
      format: "opaque",
      clientSecret: async () => {
        started();
        return new Promise<string>(() => {});
      },
    },
    lifetime.signal,
  );
  const result = tokens.verify(opaqueToken, signal());
  await initiated;
  lifetime.abort("private reason");
  await expect(result).rejects.toThrow(/^cancelled$/);
  expect(fetcher).not.toHaveBeenCalled();
});

test("bounds a stalled introspection and preserves the caller's deadline error", async () => {
  vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
  const tokens = verifier({ format: "opaque" });
  await expect(tokens.verify(opaqueToken, AbortSignal.timeout(20))).rejects.toMatchObject({
    code: "deadline_exceeded",
  });
});

test("introspection never follows redirects", async () => {
  let redirectReached = false;
  const server = createServer((request, response) => {
    if (request.url === "/introspect") response.writeHead(307, { location: "/untrusted" });
    else redirectReached = true;
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server");
  const origin = "http://127.0.0.1:" + address.port;
  try {
    const tokens = verifier({
      issuer: origin + "/realm",
      introspectionEndpoint: origin + "/introspect",
      jwksUri: "",
      profile: "loopback",
      format: "opaque",
    });
    await expect(tokens.verify(opaqueToken, signal())).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(redirectReached).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("validates configured origins and requires an introspection credential", () => {
  for (const options of [
    { jwksUri: "https://other.example/jwks" },
    { introspectionEndpoint: "https://other.example/introspect" },
    { resource: "http://books.example/mcp" },
    { resource: "https://books.example/mcp?query" },
    { clientId: "https://client.example/mcp-client" },
    { clientSecret: undefined },
  ]) {
    expect(() => verifier(options as Partial<OAuthTokenConfig>)).toThrow("invalid_argument");
  }
});
