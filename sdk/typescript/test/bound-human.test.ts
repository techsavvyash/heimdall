import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { TokenVerifier } from "../src/internal/token-verifier.js";
import { IdentityVerifier } from "../src/internal/identity-verifier.js";

const f = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/bound-human.json", import.meta.url), "utf8"),
);
const config = {
  issuer: f.issuer,
  audience: f.audience,
  jwksUri: f.issuer + "/keys",
  profile: "production" as const,
  productId: "ledger",
  environment: "production",
  policyVersion: "v1",
  clientId: "confidential-web",
};

afterEach(() => vi.unstubAllGlobals());
function setup() {
  const status = {
    active: true,
    iss: f.issuer,
    sub: f.subject,
    client_id: f.clientId,
    aud: f.audience,
    exp: f.now / 1000 + 3600,
  };
  const live = vi.fn<() => Response>(() => Response.json(status));
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/keys")) return Response.json(f.jwks);
      if (url.endsWith("/introspect")) return live();
      return Response.json({ user: { state: "USER_STATE_ACTIVE", userId: f.subject, human: {} } });
    }),
  );
  return {
    status,
    live,
    verifier: new IdentityVerifier(
      config,
      async () => "test",
      { check: async () => false, invalidate: async () => {} },
      () => f.now,
    ),
  };
}

test("client binding requires signed client and fresh live client from the same provider", async () => {
  const { status, live, verifier } = setup();
  await verifier.verify(f.access);
  const actor = await verifier.verifyClient(f.access, f.clientId);
  expect(actor.clientId).toBe(f.clientId);
  expect(actor.subject).toBe(f.subject);
  expect(live).toHaveBeenCalledTimes(2);
  await expect(verifier.verifyClient(f.absent, f.clientId)).rejects.toThrow("unauthenticated");
  await expect(verifier.verifyClient(f.access, "other")).rejects.toThrow("unauthenticated");
  status.client_id = "other";
  await expect(verifier.verifyClient(f.access, f.clientId)).rejects.toThrow("unauthenticated");
  status.client_id = f.clientId;
  status.active = false;
  await expect(verifier.verifyClient(f.access, f.clientId)).rejects.toThrow("unauthenticated");
  expect(live).toHaveBeenCalledTimes(4);
});

test("signed authentication time is distinct from issuance and cannot be inferred", async () => {
  setup();
  const verifier = new TokenVerifier(config, () => f.now);
  const login = (jwt: string) => verifier.verifyIDToken(jwt, f.clientId, f.nonce, f.access);
  expect((await login(f.login)).authenticatedAt).toBe(f.now - 900_000);
  expect((await login(f.missing)).authenticatedAt).toBeUndefined();
  await expect(login(f.future)).rejects.toThrow("unauthenticated");
});
