import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { AuditAppend, Principal } from "../../runtime.js";
import { sha256 } from "../agents/assertion.js";
import { AgentRuntime } from "../agents/runtime.js";
import type {
  AgentReceipt,
  CredentialRegistration,
  HostWorkloadVerifier,
  ManagementInput,
  OperationTarget,
  SpiffeBinding,
} from "../agents/types.js";
import { validateAuditShape } from "../audit-shape.js";
import type { AuditedAuthentication } from "../audited-authentication.js";
import { commitAuditEvent, known } from "../audited-decision.js";
import { hashSecret } from "../binding.js";
import { checkCancellation, HeimdallError, redactError } from "../errors.js";
import { encodeIdentity } from "../identity-encoding.js";
import { sdkVersion } from "../version.js";
import type { Scope } from "./proof.js";

const permissions = {
  "auth.agents.register": "agents.register",
  "auth.agents.addCredential": "agents.add_credential",
  "auth.agents.rotateCredential": "agents.rotate_credential",
  "auth.agents.revokeCredential": "agents.revoke_credential",
  "auth.agents.disable": "agents.disable",
  "auth.agents.status": "agents.status",
  "auth.agents.retryCleanup": "agents.retry_cleanup",
} as const;

type AgentPermission = (typeof permissions)[keyof typeof permissions];
type Management = Omit<ManagementInput, "actor" | "actorEvidence">;
type Registration = Omit<CredentialRegistration, "actor" | "actorEvidence">;
type AgentTarget = Management & { agentSubject: string };
type CredentialTarget = AgentTarget & { credentialId: string };
type Call = Readonly<{ signal: AbortSignal }>;
type Begin = Readonly<{ workloadEvidence: unknown }>;
type Issue = Parameters<AgentRuntime["issue"]>[0];
type AgentStatus = AgentReceipt & { status: "confirmed" };

export type AgentOptions = Readonly<{
  organizationId: string;
  managementCredential(signal: AbortSignal): Promise<string>;
  requireKeyExpiry?: boolean;
  workload: HostWorkloadVerifier;
  spiffe?: SpiffeBinding;
  authorize(
    actor: Readonly<{ issuer: string; subject: string }>,
    permission: AgentPermission,
    target: OperationTarget,
    signal: AbortSignal,
  ): Promise<boolean>;
}>;

export type Agents = Readonly<{
  register(actor: Principal, input: Management, call: Call): Promise<AgentStatus>;
  addCredential(actor: Principal, input: Registration, call: Call): Promise<AgentStatus>;
  rotateCredential(
    actor: Principal,
    input: Registration & { previousId: string },
    call: Call,
  ): Promise<AgentStatus>;
  revokeCredential(actor: Principal, input: CredentialTarget, call: Call): Promise<AgentStatus>;
  disable(actor: Principal, input: AgentTarget, call: Call): Promise<AgentStatus>;
  retryCleanup(actor: Principal, input: Management, call: Call): Promise<AgentStatus>;
  status(actor: Principal, input: Management, call: Call): Promise<AgentStatus>;
  begin(input: Begin, call: Call): ReturnType<AgentRuntime["begin"]>;
  issue(input: Issue, call: Call): ReturnType<AgentRuntime["issue"]>;
}>;

type Ports = Readonly<{
  scope: Scope;
  pool: Pool;
  clients: string[];
  auth: AuditedAuthentication;
  modelId: string;
  manifestVersion: number;
  policyVersion: string;
  append: AuditAppend;
  profile: "production" | "loopback";
  clientId: string;
  clientSecret: string;
}>;

type Authorized = { id: string; permission: AgentPermission; targetDigest: string };
type Evidence = { actor: Principal; decision?: Authorized };

const reference = (...fields: (string | number)[]) => sha256(JSON.stringify(fields));

function operationDigest(scope: Scope, action: AgentPermission, target: OperationTarget) {
  return reference(
    "heimdall.agent.operation.v1",
    scope.productId,
    scope.environment,
    scope.issuer,
    action,
    target.operationId,
    target.agentSubject ?? "",
    target.credentialId ?? "",
    target.providerSubject ?? "",
    target.keyId ?? "",
  );
}

function callSignal(call: Call) {
  if (!(call?.signal instanceof AbortSignal)) throw new HeimdallError("invalid_argument");
  checkCancellation(call.signal);
  return call.signal;
}

function baseEvent(ports: Ports, action: string, requestId: string, started: number) {
  return {
    schemaVersion: 1,
    eventId: randomUUID(),
    eventVersion: 1,
    occurredAt: started,
    recordedAt: Math.max(Date.now(), started),
    productId: ports.scope.productId,
    environment: ports.scope.environment,
    tenantId: null,
    source: "sdk",
    sdkVersion,
    attributes: {},
    action,
    requestId,
    policyVersion: ports.policyVersion,
  };
}

async function recordManagement(
  ports: Ports,
  evidence: Evidence,
  operationId: string,
  started: number,
  result: AgentReceipt | undefined,
  failure: unknown,
) {
  const decision = evidence.decision;
  if (!decision) return;
  const actor = evidence.actor;
  const outcome = failure !== undefined ? known(failure).code : undefined;
  const reason =
    outcome ??
    (decision.permission === "agents.retry_cleanup" && result?.providerCleanup === "unknown"
      ? "outcome_unknown"
      : undefined);
  const resultDigest = result
    ? reference(
        "heimdall.agent.result.v1",
        decision.targetDigest,
        result.action,
        result.agentSubject,
        result.credentialId ?? "",
        result.revision,
        result.providerCleanup ?? "",
      )
    : decision.targetDigest;
  const event = {
    ...baseEvent(ports, decision.permission, decision.targetDigest, started),
    eventType: "heimdall.policy.completed",
    actor: {
      kind: "user",
      issuer: actor.issuer,
      subject: actor.subject,
      ...(actor.clientId === undefined ? {} : { clientId: actor.clientId }),
    },
    target: { type: "agent_operation", id: resultDigest },
    operationId,
    decisionId: decision.id,
    permission: decision.permission,
    modelId: ports.modelId,
    manifestVersion: ports.manifestVersion,
    outcome: reason === undefined ? "succeeded" : "failed",
    ...(reason === undefined ? {} : { reasonCode: reason }),
  };
  try {
    await commitAuditEvent(event, ports.append, validateAuditShape);
  } catch {
    if (outcome === "outcome_unknown" && failure instanceof HeimdallError)
      throw redactError(failure);
    throw new HeimdallError("audit_unavailable", operationId);
  }
}

function loginReason(code: ReturnType<typeof known>["code"]) {
  if (code === "unauthenticated" || code === "forbidden") return "deny";
  if (code === "invalid_argument") return "invalid";
  if (code === "cancelled") return "cancelled";
  return "unavailable";
}

async function recordLogin(
  ports: Ports,
  action: "agents.begin" | "agents.issue",
  started: number,
  association: string | undefined,
  failure?: unknown,
) {
  const requestId = reference(
    "heimdall.agent.login.v1",
    ports.scope.productId,
    ports.scope.environment,
    ports.scope.issuer,
    association ?? randomUUID(),
  );
  const code = failure === undefined ? undefined : known(failure).code;
  await commitAuditEvent(
    {
      ...baseEvent(ports, action, requestId, started),
      eventType: code ? "heimdall.authentication.completed" : "heimdall.agent_login.completed",
      actor: { kind: "unknown" },
      target: { type: "agent_login", id: requestId },
      outcome: code ? loginReason(code) : "succeeded",
      ...(code ? { reasonCode: code } : {}),
    },
    ports.append,
    validateAuditShape,
  );
}

export async function createAgents(
  supplied: Ports,
  options: AgentOptions,
  signal: AbortSignal,
): Promise<{ api: Agents; runtime: AgentRuntime }> {
  if (
    !options ||
    !supplied?.auth ||
    typeof options.authorize !== "function" ||
    typeof options.managementCredential !== "function" ||
    typeof supplied.append !== "function"
  )
    throw new HeimdallError("invalid_argument");
  const ports = { ...supplied, scope: { ...supplied.scope } };
  const authorize = options.authorize.bind(options);
  const liveRequests = new WeakSet<Evidence>();
  const runtime = await AgentRuntime.create(
    {
      scope: ports.scope,
      pool: ports.pool,
      clients: ports.clients,
      workload: options.workload,
      ...(options.spiffe === undefined ? {} : { spiffe: options.spiffe }),
      zitadel: {
        audience: ports.scope.audience,
        transportProfile: ports.profile,
        organizationId: options.organizationId,
        managementCredential: options.managementCredential.bind(options),
        ...(options.requireKeyExpiry === undefined
          ? {}
          : { requireKeyExpiry: options.requireKeyExpiry }),
        introspection: { clientId: ports.clientId, clientSecret: ports.clientSecret },
      },
      async authorize(actorRef, control, target, operation, proof) {
        const request = proof as Evidence;
        if (!liveRequests.has(request) || !ports.auth.owns(request.actor)) {
          throw new HeimdallError("unauthenticated");
        }
        const actor = request.actor;
        if (encodeIdentity(actor.issuer, actor.subject) !== actorRef) {
          throw new HeimdallError("unauthenticated");
        }
        const permission = permissions[control];
        const targetDigest = operationDigest(ports.scope, permission, target);
        let decisionId: string | undefined;
        const allowed = await ports.auth.checkPermission(
          actor,
          null,
          permission,
          ports.modelId,
          ports.manifestVersion,
          async (s, decision) => {
            decisionId = decision;
            if (actor.kind !== "human" || "execution" in actor || !actor.clientId) return false;
            return authorize(
              Object.freeze({ issuer: actor.issuer, subject: actor.subject }),
              permission,
              Object.freeze({ ...target }),
              s,
            );
          },
          operation,
          undefined,
          { type: "agent_operation", id: targetDigest },
        );
        if (!allowed || !decisionId) throw new HeimdallError("forbidden");
        request.decision = { id: decisionId, permission, targetDigest };
      },
    },
    signal,
  );

  const manage = async (
    actor: Principal,
    input: Management,
    call: Call,
    apply: (selected: ManagementInput, signal: AbortSignal) => Promise<AgentReceipt>,
  ): Promise<AgentStatus> => {
    const signal = callSignal(call);
    if (!ports.auth.owns(actor)) throw new HeimdallError("unauthenticated");
    if (!input) throw new HeimdallError("invalid_argument");
    const started = Date.now();
    const operationId = input.operationId;
    const evidence: Evidence = { actor };
    liveRequests.add(evidence);
    let result: AgentReceipt;
    try {
      result = await apply(
        {
          actor: encodeIdentity(actor.issuer, actor.subject),
          operationId,
          actorEvidence: evidence,
        },
        signal,
      );
    } catch (error) {
      await recordManagement(ports, evidence, operationId, started, undefined, error);
      throw error instanceof HeimdallError ? redactError(error) : known(error);
    } finally {
      liveRequests.delete(evidence);
    }
    await recordManagement(ports, evidence, operationId, started, result, undefined);
    return Object.freeze({ ...result, status: "confirmed" });
  };

  const api: Agents = Object.freeze({
    register: (actor, input, call) =>
      manage(actor, input, call, (request, signal) => runtime.register(request, signal)),
    addCredential: (actor, input, call) =>
      manage(actor, input, call, (request, signal) =>
        runtime.addCredential({ ...input, ...request }, signal),
      ),
    rotateCredential: (actor, input, call) =>
      manage(actor, input, call, (request, signal) =>
        runtime.rotateCredential({ ...input, ...request }, signal),
      ),
    revokeCredential: (actor, input, call) =>
      manage(actor, input, call, (request, signal) =>
        runtime.revokeCredential({ ...input, ...request }, signal),
      ),
    disable: (actor, input, call) =>
      manage(actor, input, call, (request, signal) =>
        runtime.disable({ ...input, ...request }, signal),
      ),
    retryCleanup: (actor, input, call) =>
      manage(actor, input, call, (request, signal) => runtime.retryCleanup(request, signal)),
    status: (actor, input, call) =>
      manage(actor, input, call, (request, signal) => runtime.status(request, signal)),
    async begin(input, call) {
      const signal = callSignal(call);
      const started = Date.now();
      let result: Awaited<ReturnType<AgentRuntime["begin"]>>;
      try {
        if (!input) throw new HeimdallError("invalid_argument");
        result = await runtime.begin(input.workloadEvidence, signal);
      } catch (error) {
        await recordLogin(ports, "agents.begin", started, undefined, error);
        throw error instanceof HeimdallError ? redactError(error) : known(error);
      }
      await recordLogin(ports, "agents.begin", started, result.assertionId);
      return result;
    },
    async issue(input, call) {
      const signal = callSignal(call);
      const started = Date.now();
      let association: string | undefined;
      let result: Awaited<ReturnType<AgentRuntime["issue"]>>;
      try {
        if (!input) throw new HeimdallError("invalid_argument");
        association = hashSecret(input.flow);
        result = await runtime.issue(input, signal);
      } catch (error) {
        await recordLogin(ports, "agents.issue", started, association, error);
        throw error instanceof HeimdallError ? redactError(error) : known(error);
      }
      await recordLogin(ports, "agents.issue", started, association);
      return result;
    },
  });
  return { api, runtime };
}
