import type { ExecutionEvidence } from "../delegation/types.js";
import type { Pool } from "pg";
import type { ResourceAccess } from "../../runtime.js";
import type { AuditedAuthentication } from "../audited-authentication.js";
import type { createBoundIdentity } from "../identity-runtime/index.js";
import type { IdentityOptions } from "../identity-runtime/types.js";
import type { PinnedModel } from "../model-binding.js";
import { checkMembershipGenerationReadiness } from "../postgres/membership-generations.js";
import { Engine } from "../delegation/engine.js";
import { PostgresStore } from "../delegation/postgres.js";
import { invalid, validateLimits } from "../delegation/validation.js";
import { bounded } from "../cancellation.js";
import { ClientRegistry, type Catalog } from "./client-policy.js";
import { createLiveAuthority } from "./live.js";
import { createExecutions } from "./task.js";
import { createAgents, type AgentOptions } from "./administration.js";
import { createHandoffs } from "./handoff.js";
import type { AuditOptions } from "./task-audit.js";
import type { TaskOptions } from "./types.js";
import type { Scope } from "./proof.js";

export type AuthorityOptions = TaskOptions & { readonly agents?: AgentOptions };
type Dependencies = AuditOptions & {
  pool: Pool;
  scope: Scope;
  clientId: string;
  auth: AuditedAuthentication;
  model: PinnedModel;
  profile: "production" | "loopback";
  allows: (workspaceId: string, signal: AbortSignal) => Promise<boolean>;
  bound: Awaited<ReturnType<typeof createBoundIdentity>>;
  clientSecret: (signal: AbortSignal) => Promise<string>;
  resourceAccess: ResourceAccess | undefined;
};

// Snapshot the declared clients and callbacks before the first discovery or storage request.
export function captureAuthority(
  input: AuthorityOptions,
  identity: IdentityOptions | undefined,
  known: Catalog,
) {
  if (
    !identity ||
    !input ||
    typeof input.resolveTask !== "function" ||
    [input.constrain, input.participantSession, input.verifyHumanWorkload].some(
      (v) => v !== undefined && typeof v !== "function",
    )
  )
    invalid();
  const registry = new ClientRegistry(input.clients, known);
  if (input.delegation !== undefined) validateLimits(input.delegation);
  const humans = new Set(identity.clients.map((c) => c.clientId));
  if (
    registry.clientsFor("human").length !== humans.size ||
    [...humans].some((id) => !registry.accepts(id, "human"))
  )
    invalid();
  const agentClients = registry.clientsFor("agent");
  if (agentClients.length > 0 !== (input.agents !== undefined)) invalid();
  for (const c of input.clients) {
    if (c.modes.includes("delegated") && !input.delegation) invalid();
    if (
      c.principals.includes("human") &&
      c.modes.some((m) => m !== "independent") &&
      !input.verifyHumanWorkload
    )
      invalid();
  }
  const a = input.agents;
  if (
    a !== undefined &&
    (!a ||
      typeof a.workload?.verifyRegistration !== "function" ||
      typeof a.workload.verify !== "function" ||
      typeof a.authorize !== "function" ||
      typeof a.managementCredential !== "function" ||
      (a.spiffe !== undefined && typeof a.spiffe?.verify !== "function"))
  )
    invalid();
  const options: AuthorityOptions = Object.freeze({
    ...input,
    clients: [], // All client entries have been copied into the registry.
    ...(input.delegation ? { delegation: Object.freeze({ ...input.delegation }) } : {}),
    ...(a
      ? {
          agents: Object.freeze({
            ...a,
            workload: Object.freeze({
              verifyRegistration: a.workload.verifyRegistration.bind(a.workload),
              verify: a.workload.verify.bind(a.workload),
            }),
            ...(a.spiffe
              ? { spiffe: Object.freeze({ ...a.spiffe, verify: a.spiffe.verify.bind(a.spiffe) }) }
              : {}),
          }),
        }
      : {}),
  });
  return { registry, options, agentClients };
}
export async function createAuthority(
  ports: Dependencies,
  configuration: ReturnType<typeof captureAuthority>,
  signal: AbortSignal,
) {
  const { pool, scope, bound, auth, resourceAccess } = ports;
  const { options, registry, agentClients } = configuration;
  const store = new PostgresStore(pool);
  await checkMembershipGenerationReadiness(pool, signal);
  await store.ready(signal);
  const agents = options.agents
    ? await createAgents(
        {
          ...ports,
          clients: agentClients,
          clientSecret: await bounded(ports.clientSecret, signal),
        },
        options.agents,
        signal,
      )
    : undefined;
  const live = createLiveAuthority({
    scope,
    pool,
    registry,
    model: ports.model,
    allows: ports.allows,
    async active(actor, workspaceId, s) {
      if (actor.kind === "agent") return agents ? agents.runtime.isActive(actor.subject, s) : false;
      if (options.participantSession) {
        const session = await bounded(
          (op) => options.participantSession!(Object.freeze({ ...actor }), workspaceId, op),
          s,
        );
        if (session !== null) {
          const human = await bound.api.authenticate(session, { signal: s, activity: false });
          if (human.subject !== actor.subject || human.issuer !== actor.issuer) return false;
          await auth.currentHuman(human, workspaceId, s);
          return true;
        }
      }
      return bound.activeHuman(actor.subject, workspaceId, s);
    },
    ...(resourceAccess
      ? {
          resourceAccess: (workspaceId, type, id, s) =>
            resourceAccess(Object.freeze({ workspaceId, type, id }), s),
        }
      : {}),
    ...(options.constrain ? { constrain: options.constrain } : {}),
  });
  const engine = new Engine(store, live, {
    ...(options.delegation ? { delegation: options.delegation } : {}),
    ...(agents
      ? {
          issuingAgent: (source: ExecutionEvidence, s: AbortSignal) =>
            agents.runtime.issuingAgent(
              source.executor.subject,
              source.clientId,
              source.executionId,
              s,
            ),
        }
      : {}),
  });
  auth.enableClients(registry);
  const task = createExecutions({
    ...ports,
    identity: bound.api,
    registry,
    options,
    engine,
    ...(agents ? { agents: agents.runtime } : {}),
  });
  return {
    api: Object.freeze({ executions: task.api, ...(agents ? { agents: agents.api } : {}) }),
    tenant: (workspaceId: string) =>
      createHandoffs({ ...ports, engine, evidence: task.evidence }, workspaceId),
  };
}
