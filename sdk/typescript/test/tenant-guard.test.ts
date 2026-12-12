import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { afterEach, expect, it, vi } from "vitest";
import type { Operation } from "../src/guard.js";
import { auditDigest } from "../src/internal/audit-receipts.js";
import { AuditedAuthentication } from "../src/internal/audited-authentication.js";
import { HeimdallError } from "../src/internal/errors.js";
import { ClientRegistry } from "../src/internal/execution/client-policy.js";
import { tenantGuard } from "../src/internal/tenant-guard.js";
import type { Principal } from "../src/runtime.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/bound-human.json", import.meta.url), "utf8"),
) as {
  issuer: string;
  audience: string;
  now: number;
  subject: string;
  clientId: string;
  access: string;
  jwks: unknown;
};
const scope = { productId: "ledger", environment: "production", workspaceId: "north" };
const permission = "report.send";

afterEach(() => vi.unstubAllGlobals());

it("admits only the current bound identity and registered mode on the active managed workspace", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/keys")) return Response.json(fixture.jwks);
      if (url.endsWith("/introspect"))
        return Response.json({
          active: true,
          iss: fixture.issuer,
          sub: fixture.subject,
          client_id: fixture.clientId,
          aud: fixture.audience,
          exp: fixture.now / 1_000 + 3_600,
        });
      return Response.json({
        user: { state: "USER_STATE_ACTIVE", userId: fixture.subject, human: {} },
      });
    }),
  );
  const auth = new AuditedAuthentication(
    {
      issuer: fixture.issuer,
      audience: fixture.audience,
      jwksUri: fixture.issuer + "/keys",
      profile: "production",
      productId: scope.productId,
      environment: scope.environment,
      policyVersion: "v1",
      clientId: fixture.clientId,
    },
    async () => "credential",
    { check: async () => false, invalidate: async () => {} },
    async (event) => ({
      productId: scope.productId,
      environment: scope.environment,
      eventId: String(event.eventId),
      recordedAt: Number(event.recordedAt),
      payloadDigest: auditDigest(event),
    }),
    () => fixture.now,
  );
  const signal = AbortSignal.timeout(5000);
  const legacy = (await auth.verify(fixture.access, "bearer", signal)) as Principal;
  const clients = new ClientRegistry(
    [
      {
        clientId: fixture.clientId,
        principals: ["human"],
        modes: ["independent"],
        allGranted: true,
      },
    ],
    (name) => name === permission,
  );
  auth.enableBoundSessions(async (handle, client, _, signal) => {
    if (handle !== "session-handle") throw new HeimdallError("unauthenticated");
    const principal = await auth.verifyClient(fixture.access, client, signal);
    return { principal, check: async () => {} };
  });
  auth.enableClients(clients);
  const bound = (await Effect.runPromise(
    auth.authenticateEffect("session-handle", fixture.clientId, false, signal),
  )) as Principal;
  const check = vi.fn<
    (user: string, workspace: string, permission: string, signal: AbortSignal) => Promise<boolean>
  >(async () => true);
  let active = false;
  const inputs: Parameters<typeof tenantGuard>[0] = {
    auth,
    scope,
    clients,
    model: { check },
    modelId: "model",
    manifestVersion: 1,
    permissions: { [permission]: "p_0" },
    active: async () => active,
    resource: async () => ({ allowed: false }),
  };
  const resolve = vi.fn<Operation<string, string, string>["resolve"]>(() => ({
    effect: {
      connectionId: "connection",
      connectionGeneration: 1,
      accountId: "account",
      destinationId: "destination",
      contentDigest: "a".repeat(64),
      resource: { type: "report", id: "item", incarnation: "item_v1" },
    },
    delivery: "report-content",
  }));
  const execute = vi.fn<Operation<string, string, string>["execute"]>(() => "delivered");
  const operation: Operation<string, string, string> = {
    action: permission,
    resolve,
    requireAll: () => [{ permission }],
    execute,
  };
  const send = tenantGuard(inputs)(operation);
  await expect(send(legacy, "item", { signal })).rejects.toThrow("unauthenticated");
  await expect(send(bound, "item", { signal })).rejects.toThrow("forbidden");
  active = true;
  const delegatedOnly = new ClientRegistry(
    [{ clientId: fixture.clientId, principals: ["human"], modes: ["delegated"], allGranted: true }],
    (name) => name === permission,
  );
  await expect(
    tenantGuard({ ...inputs, clients: delegatedOnly })(operation)(bound, "item", { signal }),
  ).rejects.toThrow("unauthenticated");
  expect(check).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  await expect(send(bound, "item", { signal })).resolves.toBe("delivered");
  expect(check).toHaveBeenCalled();
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(execute).toHaveBeenCalledTimes(1);
});
