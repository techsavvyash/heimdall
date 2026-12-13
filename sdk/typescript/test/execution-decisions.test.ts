import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { AuditedAuthentication } from "../src/internal/audited-authentication.js";
import { auditDigest } from "../src/internal/audit-receipts.js";
import { HeimdallError } from "../src/internal/errors.js";
import { ClientRegistry } from "../src/internal/execution/client-policy.js";
import type { ExecutionAudit } from "../src/internal/execution-audit.js";
const cases = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/execution-audit.json", import.meta.url),
    "utf8",
  ),
).cases as {
  name: string;
  actor: { execution: ExecutionAudit; subject: string; issuer: string };
}[];
test("a task is never evaluated as an ordinary principal, even when the ordinary path allows", async () => {
  const { actor } = cases.find((x) => x.name === "agent delegated")!;
  const records: Record<string, unknown>[] = [];
  const auth = new AuditedAuthentication(
    {
      issuer: actor.issuer,
      audience: "api",
      jwksUri: actor.issuer + "/keys",
      profile: "production",
      productId: "ledger",
      environment: "production",
      policyVersion: "v1",
      clientId: "web",
    },
    async () => "test",
    { check: async () => false, invalidate: async () => {} },
    async (event) => {
      records.push(event);
      return {
        productId: "ledger",
        environment: "production",
        eventId: String(event.eventId),
        recordedAt: Number(event.recordedAt),
        payloadDigest: auditDigest(event),
      };
    },
  );
  auth.enableBoundSessions(async () => {
    throw new Error("human fallback");
  });
  auth.enableClients(
    new ClientRegistry(
      [
        {
          clientId: actor.execution.clientId,
          principals: ["agent"],
          modes: ["delegated"],
          permissions: [{ permission: "read" }],
        },
      ],
      (p) => p === "read",
    ),
  );
  let revoked = false;
  const check = vi.fn<() => Promise<void>>(async () => {
    if (revoked) throw new HeimdallError("unauthenticated");
  });
  const allows = vi.fn<() => Promise<boolean>>(async () => true);
  const signal = AbortSignal.timeout(10000);
  const p = await auth.verifyExecution(
    async () => ({
      actor: { issuer: actor.issuer, subject: actor.subject, kind: "agent" },
      authority: { issuer: actor.issuer, ...actor.execution.authority },
      expiresAt: Date.now() + 60000,
      audit: actor.execution,
      check,
      allows,
    }),
    signal,
  );
  const fallback = vi.fn<() => Promise<boolean>>(async () => true);
  const decide = (tenant: string, permission: string) =>
    auth.checkPermission(
      p,
      tenant,
      permission,
      "model",
      1,
      fallback,
      signal,
      undefined,
      undefined,
      false,
      { permission },
    );
  expect(await decide("north", "read")).toBe(true);
  expect(check).toHaveBeenCalledTimes(2);
  expect(await decide("north", "delete")).toBe(false);
  expect(await decide("south", "read")).toBe(false);
  expect(
    await auth.checkPermission(p, "north", "membership.add_member", "model", 1, fallback, signal),
  ).toBe(false);
  expect(await auth.checkPermission(p, null, "sessions.list", "model", 1, fallback, signal)).toBe(
    false,
  );
  revoked = true;
  await expect(decide("north", "read")).rejects.toThrow("unauthenticated");
  expect(fallback).not.toHaveBeenCalled();
  expect(allows).toHaveBeenCalledTimes(1);
  expect(records.map((e) => e.outcome)).toEqual([
    "succeeded",
    "requested",
    "allow",
    ...Array(5).fill(["requested", "deny"]).flat(),
  ]);
  expect(records.every((e) => JSON.stringify(e.actor) === JSON.stringify(records[0]!.actor))).toBe(
    true,
  );
  expect(records[0]?.actor).toEqual(actor);
  await expect(
    auth.checkPermission({ ...p }, "north", "read", "model", 1, fallback, signal),
  ).rejects.toThrow("unauthenticated");
});
