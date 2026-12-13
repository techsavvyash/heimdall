import * as Effect from "effect/Effect";
import { AuditedAuthentication } from "../src/internal/audited-authentication.js";
import { HeimdallError } from "../src/internal/errors.js";
import { auditDigest } from "../src/internal/audit-receipts.js";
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

test("the same principal rechecks its live family, workspace and SSO before each decision", async () => {
  setup();
  const events: Record<string, unknown>[] = [];
  const auth = new AuditedAuthentication(
    config,
    async () => "test",
    { check: async () => false, invalidate: async () => {} },
    async (event) => {
      events.push(event);
      return {
        productId: "ledger",
        environment: "production",
        eventId: String(event.eventId),
        recordedAt: Number(event.recordedAt),
        payloadDigest: auditDigest(event),
      };
    },
    () => f.now,
    async (tenant) =>
      tenant === "north"
        ? {
            organizationId: "org",
            providerId: "corp",
            protocol: "saml",
            policyVersion: "revision",
            maxAgeMs: 60_000,
          }
        : null,
  );
  const signal = AbortSignal.timeout(5000);
  const calls: string[] = [];
  let failure: "unavailable" | "unauthenticated" | undefined;
  auth.enableBoundSessions(async (handle, clientId, activity, operation) => {
    if (handle !== "session-handle") throw new HeimdallError("unauthenticated");
    const principal = await auth.verifyClient(f.access, clientId, operation);
    expect(auth.owns(principal)).toBe(false);
    return {
      principal,
      enterprise: {
        productId: config.productId,
        environment: config.environment,
        issuer: f.issuer,
        subject: f.subject,
        clientId: f.clientId,
        tenantId: "north",
        organizationId: "org",
        providerId: "corp",
        policyVersion: "revision",
        protocol: "saml",
        upstreamSubject: "user",
        providerSessionId: "sid",
        authTime: f.now,
        verifiedAt: f.now,
      },
      check: async (workspace, authorized) => {
        calls.push(String(workspace) + (authorized && activity ? "+" : ""));
        if (failure) throw new HeimdallError(failure);
      },
    };
  });
  await expect(auth.verify(f.access, "bearer", signal)).rejects.toThrow("unauthenticated");
  await expect(auth.verifyMembershipOperator(f.access, signal)).rejects.toThrow("unauthenticated");
  const principal = await Effect.runPromise(
    auth.authenticateEffect("session-handle", f.clientId, true, signal),
  );
  const evaluate = vi.fn<() => Promise<boolean>>(async () => true);
  const decide = (workspace: string) =>
    auth.checkPermission(principal, workspace, "workspace.member", "model", 1, evaluate, signal);
  expect(await decide("north")).toBe(true);
  failure = "unavailable";
  await expect(decide("south")).rejects.toThrow("unavailable");
  failure = "unauthenticated";
  await expect(decide("north")).rejects.toThrow("unauthenticated");
  expect(calls).toEqual(["north", "north+", "south", "north"]);
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(JSON.stringify([events, principal])).not.toContain("session-handle");
  expect(JSON.stringify(events)).not.toContain(f.access);
  expect(events.filter((e) => e.eventType === "heimdall.authorization.completed")).toHaveLength(3);
});
