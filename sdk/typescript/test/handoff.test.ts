import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import type { AuditAppend, ExecutionPrincipal } from "../src/runtime.js";
import { AuditedAuthentication } from "../src/internal/audited-authentication.js";
import { auditDigest } from "../src/internal/audit-receipts.js";
import type { Engine } from "../src/internal/delegation/engine.js";
import type { ExecutionEvidence, OperationReceipt } from "../src/internal/delegation/types.js";
import { HeimdallError } from "../src/internal/errors.js";
import type { ExecutionAudit } from "../src/internal/execution-audit.js";
import { ClientRegistry } from "../src/internal/execution/client-policy.js";
import { createHandoffs } from "../src/internal/execution/handoff.js";

function fixture(path: string) {
  return JSON.parse(
    readFileSync(new URL("../../../contracts/fixtures/" + path, import.meta.url), "utf8"),
  );
}

const actor = fixture("execution-audit.json").cases.find(
  (c: { name: string }) => c.name === "agent delegated",
).actor as {
  issuer: string;
  subject: string;
  execution: ExecutionAudit;
};
const scope = {
  issuer: actor.issuer,
  productId: "ledger",
  environment: "production",
  audience: "api",
};
const execution: ExecutionEvidence = {
  executor: { issuer: actor.issuer, subject: actor.subject, kind: "agent" },
  clientId: actor.execution.clientId,
  audience: scope.audience,
  executionId: "execution",
  mode: "delegated",
  authorityId: "parent",
  proofDigest: "a".repeat(64),
};
const command = {
  operationId: "operation",
  grantId: "grant",
  recipient: { kind: "human" as const, issuer: actor.issuer, subject: "other" },
  targets: [{ permission: "read" }],
  expiresAt: 100,
  allowRedelegation: false,
};
const receipt: OperationReceipt = { kind: "grant", id: command.grantId, revision: 1 };
const vectors = fixture("handoff-audit.json").cases as {
  name: string;
  engineError?: HeimdallError["code"];
  failAudit?: string;
  cancel?: boolean;
  outcome: string;
  decision?: string;
  policy?: string;
  reason?: string;
}[];

async function setup(
  engine: Pick<Engine, "createGrant" | "restrictGrant" | "revokeGrant" | "authorizeInstruction">,
  failAudit?: string,
) {
  const events: Record<string, unknown>[] = [];
  const append: AuditAppend = async (event, signal) => {
    assert.equal(signal.aborted, false);
    events.push(event);
    if (event.eventType === failAudit) throw new Error("test audit failure");
    return {
      productId: scope.productId,
      environment: scope.environment,
      eventId: String(event.eventId),
      recordedAt: Number(event.recordedAt),
      payloadDigest: auditDigest(event),
    };
  };
  const auth = new AuditedAuthentication(
    {
      ...scope,
      jwksUri: scope.issuer + "/keys",
      profile: "production",
      policyVersion: "v1",
      clientId: "web",
    },
    async () => "test",
    { check: async () => false, invalidate: async () => {} },
    append,
  );
  auth.enableBoundSessions(async () => {
    throw new Error("unbound caller fallback");
  });
  auth.enableClients(
    new ClientRegistry(
      [
        {
          clientId: execution.clientId,
          principals: ["agent"],
          modes: ["delegated"],
          permissions: [{ permission: "read" }],
        },
      ],
      (permission) => permission === "read",
    ),
  );
  const principal = (await auth.verifyExecution(
    async () => ({
      actor: execution.executor,
      authority: { issuer: actor.issuer, ...actor.execution.authority },
      expiresAt: Date.now() + 60_000,
      audit: actor.execution,
      check: async () => {},
      allows: async () => {
        throw new Error("wrong authority path");
      },
    }),
    new AbortController().signal,
  )) as ExecutionPrincipal;
  events.length = 0;
  const handoffs = createHandoffs(
    {
      scope,
      modelId: "model",
      manifestVersion: 1,
      policyVersion: "v1",
      append,
      engine: engine as Engine,
      auth,
      evidence: (caller) => (caller === principal ? execution : undefined),
    },
    "north",
  );
  return { events, handoffs, principal };
}

test.each(vectors)("$name", async (vector) => {
  const cancel = new AbortController();
  const create = vi.fn<Engine["createGrant"]>(async (_scope, input) => {
    assert.deepEqual(input.caller, {
      actor: execution.executor,
      clientId: execution.clientId,
      audience: scope.audience,
      execution,
    });
    assert.equal(events[0]?.eventType, "heimdall.authorization.requested");
    if (vector.cancel) cancel.abort();
    if (vector.engineError) throw new HeimdallError(vector.engineError);
    return receipt;
  });
  const { events, handoffs, principal } = await setup(
    {
      createGrant: create,
      restrictGrant: vi.fn<Engine["restrictGrant"]>(async () => receipt),
      revokeGrant: vi.fn<Engine["revokeGrant"]>(async () => receipt),
      authorizeInstruction: vi.fn<Engine["authorizeInstruction"]>(async () => ({
        kind: "instruction",
        id: "instruction",
        revision: 1,
      })),
    },
    vector.failAudit,
  );
  const spoofed = { ...command, caller: { clientId: "spoofed" } };
  const result = await handoffs.delegations
    .create(principal, spoofed, { signal: cancel.signal })
    .then(
      (value) => {
        assert.deepEqual(value, receipt);
        return "confirmed";
      },
      (error: unknown) => {
        assert.ok(error instanceof HeimdallError);
        assert.equal(
          error.operationId,
          error.code === "outcome_unknown" ? command.operationId : undefined,
        );
        return error.code;
      },
    );
  expect(result).toBe(vector.outcome);
  expect(create).toHaveBeenCalledTimes(
    vector.failAudit === "heimdall.authorization.requested" ? 0 : 1,
  );
  expect(events[0]?.actor).toEqual(actor);
  const decision = events.find((event) => event.eventType === "heimdall.authorization.completed");
  expect(
    vector.cancel
      ? ["cancelled", "unavailable"].includes(String(decision?.outcome))
      : decision?.outcome,
  ).toBe(vector.cancel ? true : vector.decision);
  const policy = events.find((event) => event.eventType === "heimdall.policy.completed");
  expect(policy?.outcome).toBe(vector.policy);
  expect(policy?.reasonCode).toBe(vector.reason);
  expect(policy?.operationId).toBe(vector.policy ? command.operationId : undefined);
  expect(policy?.actor).toEqual(vector.policy ? actor : undefined);
});

test("authenticates a principal before exposing any engine operation and routes each typed command", async () => {
  const instruction: OperationReceipt = { kind: "instruction", id: "instruction", revision: 1 };
  const engine = {
    createGrant: vi.fn<Engine["createGrant"]>(async () => receipt),
    restrictGrant: vi.fn<Engine["restrictGrant"]>(async () => receipt),
    revokeGrant: vi.fn<Engine["revokeGrant"]>(async () => receipt),
    authorizeInstruction: vi.fn<Engine["authorizeInstruction"]>(async () => instruction),
  };
  const { events, handoffs, principal } = await setup(engine);
  const request = { signal: new AbortController().signal };
  await expect(handoffs.delegations.create({ ...principal }, command, request)).rejects.toThrow(
    "unauthenticated",
  );
  expect(events).toEqual([]);
  await expect(
    handoffs.delegations.restrict(principal, { ...command, expectedRevision: 1 }, request),
  ).resolves.toEqual(receipt);
  await expect(
    handoffs.delegations.revoke(
      principal,
      { operationId: "revoke", grantId: "grant", expectedRevision: 2 },
      request,
    ),
  ).resolves.toEqual(receipt);
  await expect(
    handoffs.instructions.authorize(
      principal,
      {
        operationId: "instruction-op",
        instructionId: "instruction",
        executor: command.recipient,
        target: { permission: "read" },
        expiresAt: 100,
      },
      request,
    ),
  ).resolves.toEqual(instruction);
  expect(
    events
      .filter((event) => event.eventType === "heimdall.policy.completed")
      .map((event) => [event.action, event.target, event.operationId]),
  ).toEqual([
    ["delegation.restrict", { type: "delegation", id: "grant" }, "operation"],
    ["delegation.revoke", { type: "delegation", id: "grant" }, "revoke"],
    ["instruction.authorize", { type: "instruction", id: "instruction" }, "instruction-op"],
  ]);
});
