import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { AgentRuntime } from "../src/internal/agents/runtime.js";
import { auditDigest } from "../src/internal/audit-receipts.js";
import type { AuditedAuthentication } from "../src/internal/audited-authentication.js";
import { hashSecret } from "../src/internal/binding.js";
import { HeimdallError } from "../src/internal/errors.js";
import { createAgents } from "../src/internal/execution/administration.js";
import type { AgentOptions } from "../src/internal/execution/administration.js";
import type { AuditAppend, Principal } from "../src/runtime.js";

const scope = {
  productId: "ledger",
  environment: "test",
  issuer: "https://issuer.example",
  audience: "project",
};
const human = Object.freeze({
  issuer: scope.issuer,
  subject: "operator",
  kind: "human",
  clientId: "human-client",
}) as Principal;
const agentSubject = "heimdall_agent_" + "a".repeat(32);
const flow = Buffer.alloc(32, 1).toString("base64url");
const signal = new AbortController().signal;
const expectedTarget = "ecab1e31fd5dd574d644e2ea1c24f0d51477039fab998aca4e5064eaa79dbde5";

async function setup(
  flags: { failAudit?: boolean; denyPolicy?: boolean; denyClient?: boolean } = {},
) {
  const events: Record<string, unknown>[] = [];
  const write = vi.fn<() => void>();
  const denied = new HeimdallError("unauthenticated");
  vi.spyOn(AgentRuntime, "create").mockImplementation(
    async (options) =>
      ({
        async register(input, s) {
          await options.authorize(
            input.actor,
            "auth.agents.register",
            { operationId: input.operationId },
            s,
            input.actorEvidence,
          );
          write();
          return { action: "register", operationId: input.operationId, agentSubject, revision: 1 };
        },
        begin: () => Promise.resolve({ flow, assertionId: hashSecret(flow), issuer: scope.issuer }),
        issue: ({ assertion }) =>
          assertion === "invalid"
            ? Promise.reject(denied)
            : Promise.resolve({ handle: flow, expiresAt: Date.now() + 60000 }),
      }) satisfies Pick<AgentRuntime, "register" | "begin" | "issue"> as unknown as AgentRuntime,
  );
  const authorize = vi.fn<AgentOptions["authorize"]>(async () => !flags.denyPolicy);
  const checkPermission = vi.fn<AuditedAuthentication["checkPermission"]>(
    async (_actor, _tenant, _permission, _model, _version, evaluate, s) =>
      flags.denyClient ? false : evaluate(s, "decision-1"),
  );
  const append: AuditAppend = async (event) => {
    events.push(event);
    if (flags.failAudit) throw new Error("private audit detail");
    return {
      productId: event.productId as string,
      environment: event.environment as string,
      eventId: event.eventId as string,
      recordedAt: event.recordedAt as number,
      payloadDigest: auditDigest(event),
    };
  };
  const { api } = await createAgents(
    {
      scope,
      pool: {} as Pool,
      clients: ["agent-client"],
      auth: {
        owns: (actor: unknown) => actor === human,
        checkPermission,
      } as unknown as AuditedAuthentication,
      modelId: "model",
      manifestVersion: 1,
      policyVersion: "policy",
      append,
      profile: "production",
      clientId: "web",
      clientSecret: "example-client-value",
    },
    {
      organizationId: "organization",
      managementCredential: async () => "example-management-value",
      authorize,
      workload: {
        verify: async () => {
          throw denied;
        },
        verifyRegistration: async () => {
          throw denied;
        },
      },
    },
    signal,
  );
  return { api, authorize, checkPermission, events, write };
}

it("binds an owned human, exact permission and operation result to the audited decision", async () => {
  const { api, authorize, checkPermission, events, write } = await setup();
  await expect(
    api.register(human, { operationId: "register-1" }, { signal }),
  ).resolves.toMatchObject({
    status: "confirmed",
    agentSubject,
  });
  expect(checkPermission.mock.calls[0]?.slice(0, 5)).toEqual([
    human,
    null,
    "agents.register",
    "model",
    1,
  ]);
  expect(checkPermission.mock.calls[0]?.[8]).toEqual({
    type: "agent_operation",
    id: expectedTarget,
  });
  expect(authorize).toHaveBeenCalledWith(
    { issuer: scope.issuer, subject: "operator" },
    "agents.register",
    { operationId: "register-1" },
    signal,
  );
  expect(write).toHaveBeenCalledTimes(1);
  expect(events).toEqual([
    expect.objectContaining({
      eventType: "heimdall.policy.completed",
      action: "agents.register",
      decisionId: "decision-1",
      operationId: "register-1",
      requestId: expectedTarget,
      outcome: "succeeded",
    }),
  ]);
});

it("refuses an unowned actor and client or product denial before an operation", async () => {
  const unrestricted = await setup({ denyPolicy: true });
  await expect(
    unrestricted.api.register({ ...human }, { operationId: "register-1" }, { signal }),
  ).rejects.toMatchObject({ code: "unauthenticated" });
  await expect(
    unrestricted.api.register(human, { operationId: "register-1" }, { signal }),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect(unrestricted.write).toHaveBeenCalledTimes(0);

  const restricted = await setup({ denyClient: true });
  await expect(
    restricted.api.register(human, { operationId: "register-1" }, { signal }),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect(restricted.authorize).toHaveBeenCalledTimes(0);
  expect(restricted.write).toHaveBeenCalledTimes(0);
});

it("withholds an operation result when its audit receipt is unavailable", async () => {
  const { api, write } = await setup({ failAudit: true });
  await expect(
    api.register(human, { operationId: "register-1" }, { signal }),
  ).rejects.toMatchObject({
    code: "audit_unavailable",
    operationId: "register-1",
  });
  expect(write).toHaveBeenCalledTimes(1);
});

it("correlates login steps without adding a raw challenge or assertion to audit", async () => {
  const { api, events } = await setup();
  await expect(api.begin({ workloadEvidence: {} }, { signal })).resolves.toMatchObject({ flow });
  await expect(
    api.issue({ workloadEvidence: {}, flow, assertion: "signed" }, { signal }),
  ).resolves.toMatchObject({ handle: flow });
  await expect(
    api.issue({ workloadEvidence: {}, flow, assertion: "invalid" }, { signal }),
  ).rejects.toMatchObject({ code: "unauthenticated" });
  expect(events.map((e) => e.eventType)).toEqual([
    "heimdall.agent_login.completed",
    "heimdall.agent_login.completed",
    "heimdall.authentication.completed",
  ]);
  expect(new Set(events.map((e) => e.requestId)).size).toBe(1);
  expect(JSON.stringify(events)).not.toContain(flow);
  expect(JSON.stringify(events)).not.toContain("signed");
});
