import { createHash, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { AgentStore } from "../src/internal/agents/postgres.js";
import { hashSecret, PostgresBindings } from "../src/internal/binding.js";
import { RecordCipher } from "../src/internal/envelopes.js";
import { SessionRuntime } from "../src/internal/sessions-v06/runtime.js";
import type { Deployment, Options } from "../src/internal/sessions-v06/types.js";

const signal = new AbortController().signal;
const operator = { principal: "operator" };
const agentClient = "agent-tool";
const siblingClient = "other-tool";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const randomId = () => randomBytes(16).toString("hex");
const deployment: Deployment = {
  productId: "editor",
  environment: "test",
  issuer: "https://issuer.example",
  audience: "test-project",
};

function options(agentClients: readonly string[]): Options {
  return {
    clients: {},
    agentClients,
    cipher: new RecordCipher("test", { test: Buffer.alloc(32, 23) }),
    authorizeManagement: async (_scope, who) => who.principal === operator.principal,
    verifyAccess: async () => {
      throw new Error("unexpected human authentication");
    },
    exchangeRefresh: async () => {
      throw new Error("unexpected human refresh");
    },
  };
}

it("accepts agent-only clients for cutoffs and leaves human selectors closed", async () => {
  const pool = new Pool();
  const clients = [agentClient];
  const runtime = new SessionRuntime(pool, deployment, options(clients));
  clients.push(siblingClient);
  try {
    expect(() => new SessionRuntime(pool, deployment, options([agentClient, agentClient]))).toThrow(
      "invalid_argument",
    );
    expect(() => new SessionRuntime(pool, deployment, options(["invalid client"]))).toThrow(
      "invalid_argument",
    );
    await expect(
      runtime.canManage(operator, { action: "revokeByClient", target: agentClient }, signal),
    ).resolves.toBe(true);
    await expect(
      runtime.canManage(operator, { action: "revokeByClient", target: siblingClient }, signal),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(runtime.begin(agentClient, signal)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(runtime.refresh(agentClient, { handle: "unused" }, signal)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(runtime.retryProviderCleanup(operator, agentClient, signal)).rejects.toMatchObject(
      { code: "invalid_argument" },
    );
    await expect(runtime.cleanupClientOperation(agentClient, "cutoff", signal)).resolves.toBe(
      "confirmed",
    );
    await expect(runtime.cleanupClientOperation(siblingClient, "cutoff", signal)).resolves.toBe(
      "pending",
    );
    const mixed = new SessionRuntime(pool, deployment, {
      ...options([agentClient]),
      clients: { [agentClient]: { absoluteMs: 300_000, idleMs: 60_000 } },
    });
    await expect(mixed.cleanupClientOperation(agentClient, "cutoff", signal)).resolves.toBe(
      "pending",
    );
  } finally {
    await pool.end();
  }
});

it.skipIf(!process.env.HEIMDALL_SESSION_AGENT_TEST_DB)(
  "refuses older agent families and challenges after an authorized agent-only client cutoff",
  async () => {
    const pool = new Pool({ connectionString: process.env.HEIMDALL_SESSION_AGENT_TEST_DB });
    const scoped = { ...deployment, environment: "editor-" + randomId() };
    const organizationId = "organization";
    const subject = "heimdall_agent_" + randomId();
    const agents = new AgentStore(pool, scoped, organizationId);
    const runtime = new SessionRuntime(pool, scoped, options([agentClient, siblingClient]));
    const scopeDigest =
      "sha256(convert_to(jsonb_build_array($1::text,$2::text,$3::text)::text,'UTF8'))";

    async function setup(clientId: string) {
      const scope = { ...scoped, clientId };
      const credentialId = "slot-" + clientId;
      const keyId = "key-" + clientId;
      const providerSubject = "machine-" + randomId();
      const workloadId = "workload-" + clientId;
      await new PostgresBindings(pool, scope).bind(
        {
          actor: operator.principal,
          operationId: "register-" + clientId,
          credentialId,
          agentId: subject,
          registration: {
            kind: "machine",
            issuer: scope.issuer,
            subject: providerSubject,
            keyIds: [keyId],
          },
        },
        signal,
      );
      const prefix = [scope.productId, scope.environment, scope.issuer];
      await pool.query(
        `INSERT INTO heimdall_agents.agents(scope,subject) VALUES (${scopeDigest},$4) ON CONFLICT DO NOTHING`,
        [...prefix, subject],
      );
      await pool.query(
        `INSERT INTO heimdall_agents.credentials
         (scope,credential_id,agent_subject,provider_issuer,provider_organization,provider_subject,workload_id)
         VALUES (${scopeDigest},$4,$5,$3,$6,$7,$8)`,
        [...prefix, credentialId, subject, organizationId, providerSubject, workloadId],
      );
      return async (executionId: string) => {
        const expiresAt = Date.now() + 120_000;
        const assignment = {
          clientId,
          audience: scope.audience,
          workloadId,
          credentialId,
          executionId,
          expiresAt,
          workspaceId: "north",
          mode: "independent" as const,
          executionDigest: sha256(executionId),
        };
        const bindings = agents.bindings(assignment);
        const { flow } = await bindings.begin(signal, assignment);
        const flowDigest = hashSecret(flow);
        const proofId = sha256("proof-" + executionId);
        return {
          claim: () =>
            agents.apply(
              {
                ...agents.execution(assignment),
                op: "claim",
                flowDigest,
                assertionDigest: proofId,
                assertionSubject: providerSubject,
                assertionKey: keyId,
              },
              signal,
            ),
          issue: () =>
            bindings.issue(
              {
                ...assignment,
                flow,
                evidence: {
                  issuer: scope.issuer,
                  subject: providerSubject,
                  clientId: providerSubject,
                  kind: "machine",
                  audience: [scope.audience],
                  active: true,
                  expiresAt,
                  source: "machine_assertion",
                  proofId,
                  flowDigest,
                  keyId,
                },
              },
              signal,
            ),
          verify: (handle: string) => bindings.verify({ ...assignment, handle }, signal),
        };
      };
    }

    try {
      const begin = await setup(agentClient);
      const beginSibling = await setup(siblingClient);
      const existing = await begin("existing");
      await existing.claim();
      const family = await existing.issue();
      const sibling = await beginSibling("sibling");
      await sibling.claim();
      const siblingFamily = await sibling.issue();
      const pending = await begin("before-claim");
      const claimed = await begin("after-claim");
      await claimed.claim();

      await expect(
        runtime.revokeByClient({ principal: "reader" }, agentClient, "cutoff", signal),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        runtime.revokeByClient(operator, "unregistered", "cutoff", signal),
      ).rejects.toMatchObject({ code: "invalid_argument" });
      await expect(existing.verify(family.handle)).resolves.toMatchObject({ kind: "agent" });

      const receipt = await runtime.revokeByClient(operator, agentClient, "cutoff", signal);
      await expect(runtime.cleanupClientOperation(agentClient, "cutoff", signal)).resolves.toBe(
        "confirmed",
      );
      await expect(existing.verify(family.handle)).rejects.toMatchObject({
        code: "unauthenticated",
      });
      await expect(pending.claim()).rejects.toMatchObject({ code: "unauthenticated" });
      await expect(claimed.issue()).rejects.toMatchObject({ code: "unauthenticated" });
      await expect(sibling.verify(siblingFamily.handle)).resolves.toMatchObject({ kind: "agent" });
      const fresh = await begin("fresh");
      await fresh.claim();
      const freshFamily = await fresh.issue();
      await expect(
        runtime.revokeByClient(operator, agentClient, "cutoff", signal),
      ).resolves.toEqual({ ...receipt, replayed: true });
      await expect(fresh.verify(freshFamily.handle)).resolves.toMatchObject({ kind: "agent" });
    } finally {
      await pool.end();
    }
  },
);
