import { afterEach, expect, test, vi } from "vitest";
import { ClientRegistry } from "../src/internal/execution/client-policy.js";
import { captureOAuth, type OAuthResourceOptions } from "../src/internal/oauth-resource.js";
import { HeimdallError } from "../src/index.js";

const permission = "invoice.read";
const known = (name: string) => name === permission;
const registry = new ClientRegistry(
  [{ clientId: "native", principals: ["human"], modes: ["independent"], allGranted: true }],
  known,
);
const resource = "https://api.example/mcp";
const issuer = "https://login.example";
const server = {
  issuer,
  clientId: "api",
  introspectionEndpoint: issuer + "/introspect",
  clientSecret: async () => "test-only",
};
const link = {
  subject: "reader",
  workspaceId: "acme",
  clientId: "native",
  handle: "A".repeat(43),
};
const client = () => ({
  clientId: "desktop",
  sessionClientId: "native",
  permissions: { [permission]: "read" },
});
const options = (): OAuthResourceOptions => ({
  resource,
  format: "opaque",
  clients: [client()],
  resolveSession: async () => link,
});
const deployment = { productId: "ledger", environment: "test", profile: "production" } as const;
afterEach(() => vi.unstubAllGlobals());

test("only an explicit client and application permission mapping enables OAuth", () => {
  expect(captureOAuth(undefined, registry, known)).toBeUndefined();
  const invalid = new HeimdallError("invalid_argument");
  expect(() => captureOAuth(options(), undefined, known)).toThrow(invalid);
  for (const clients of [
    [],
    [client(), client()],
    [{ ...client(), clientId: "bad client" }],
    [{ ...client(), sessionClientId: "unknown" }],
    [{ ...client(), permissions: {} }],
    [{ ...client(), permissions: { "invoice.edit": "write" } }],
    [{ ...client(), permissions: { [permission]: "openid" } }],
  ]) {
    expect(() => captureOAuth({ ...options(), clients }, registry, known)).toThrow(invalid);
  }
});

test("the default issuer cannot remap subjects and the captured policy cannot grow", async () => {
  const registration = client();
  let subject = "unrelated";
  const make = captureOAuth(
    {
      ...options(),
      clients: [registration],
      async resolveSession(grant) {
        expect(Object.isFrozen(grant)).toBe(true);
        return { ...link, subject };
      },
    },
    registry,
    known,
  )!;
  registration.permissions[permission] = "wider";
  const authenticate = make(deployment, server);
  const input = { resource, accessToken: "opaque" };
  const signal = new AbortController().signal;
  vi.stubGlobal("fetch", async () =>
    Response.json({
      active: true,
      iss: issuer,
      sub: "reader",
      client_id: "desktop",
      aud: resource,
      token_type: "Bearer",
      scope: "read",
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  );
  await expect(authenticate(input, signal)).rejects.toMatchObject({ code: "unauthenticated" });
  subject = "reader";
  const proof = await authenticate(input, signal);
  expect(proof.permissions.get(permission)).toBe("read");
  expect(proof.link).toEqual(link);
  subject = "unrelated";
  await expect(proof.recheck(signal)).rejects.toMatchObject({ code: "unauthenticated" });
});
