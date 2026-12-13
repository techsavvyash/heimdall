import {
  validExecutionActor,
  type AssignmentAudit,
  type ExecutionAudit,
} from "./execution-audit.js";
import { HeimdallError } from "./errors.js";

export const auditTypes: Readonly<Record<string, readonly string[]>> = {
  "heimdall.authorization.requested": ["requested"],
  "heimdall.authorization.completed": [
    "allow",
    "deny",
    "invalid",
    "unavailable",
    "cancelled",
    "outcome_unknown",
  ],
  "heimdall.membership.intent": ["requested"],
  "heimdall.membership.attempt": ["attempted"],
  "heimdall.membership.completed": ["succeeded", "failed", "outcome_unknown"],
  "heimdall.workspace.retirement.intent": ["requested"],
  "heimdall.workspace.retirement.attempt": ["attempted"],
  "heimdall.workspace.retirement.completed": ["succeeded", "failed", "outcome_unknown"],
  "heimdall.ownership.intent": ["requested"],
  "heimdall.ownership.attempt": ["attempted"],
  "heimdall.ownership.completed": ["succeeded", "failed", "outcome_unknown"],
  "heimdall.agent_login.completed": ["succeeded"],
  "heimdall.authentication.completed": ["succeeded", "deny", "invalid", "unavailable", "cancelled"],
  "heimdall.recovery.completed": ["succeeded", "failed", "outcome_unknown"],
  "heimdall.policy.completed": ["succeeded", "failed"],
  "heimdall.export.completed": ["succeeded", "failed"],
  "heimdall.identity.observed": ["succeeded", "failed"],
};
type AuditEvent = {
  productId?: string;
  eventType: string;
  eventVersion: number;
  occurredAt: number;
  recordedAt: number;
  actor: {
    kind: "user" | "agent" | "unknown" | "system";
    issuer?: string;
    subject?: string;
    clientId?: string;
    execution?: ExecutionAudit;
    assignment?: AssignmentAudit;
  };
  tenantId: string | null;
  action?: string;
  target?: { type: string; id?: string };
  source: string;
  outcome: string;
  attributes: Record<string, unknown>;
  decisionId?: string;
  parentDecisionId?: string;
  operationId?: string;
  requestId?: string;
  permission?: string;
  modelId?: string;
  manifestVersion?: number;
  policyVersion?: string;
};
const forbidden = new Set([
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "password",
  "secret",
  "clientsecret",
  "authorization",
  "cookie",
  "setcookie",
  "ciphertext",
  "actor",
  "productid",
  "environment",
  "tenantid",
  "outcome",
  "eventid",
  "__proto__",
  "constructor",
  "prototype",
]);
function attributesWeight(value: unknown, depth = 0): number {
  if (depth > 8) throw new HeimdallError("invalid_argument");
  if (value === null || typeof value === "boolean") return 1;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)
      throw new HeimdallError("invalid_argument");
    return 9;
  }
  if (typeof value === "string") {
    if (!value.isWellFormed() || Buffer.byteLength(value, "utf8") > 4096)
      throw new HeimdallError("invalid_argument");
    return 1 + Buffer.byteLength(value, "utf8");
  }
  if (Array.isArray(value)) {
    if (value.length > 32) throw new HeimdallError("invalid_argument");
    let size = 1;
    for (const item of value) {
      size += attributesWeight(item, depth + 1);
      if (size > 32768) throw new HeimdallError("invalid_argument");
    }
    return size;
  }
  if (typeof value !== "object" || value === undefined) throw new HeimdallError("invalid_argument");
  const entries = Object.entries(value);
  if (entries.length > 32) throw new HeimdallError("invalid_argument");
  let size = 1;
  for (const [key, v] of entries) {
    if (
      !key ||
      key.length > 64 ||
      /[^A-Za-z0-9_-]/.test(key) ||
      forbidden.has(key) ||
      forbidden.has(key.replace(/[_-]/g, "").toLowerCase())
    )
      throw new HeimdallError("invalid_argument");
    size += key.length + attributesWeight(v, depth + 1);
    if (size > 32768) throw new HeimdallError("invalid_argument");
  }
  return size;
}

// Only workspace-bound children of a snapshot may carry the
// initial managed revision. Both event halves must match. Other SDK attributes stay closed.
function snapshotRevision(event: AuditEvent) {
  const revision = event.attributes.workspaceRevision;
  return (
    (event.eventType === "heimdall.authorization.completed" ||
      event.eventType === "heimdall.authorization.requested") &&
    event.source === "sdk" &&
    !!event.parentDecisionId &&
    !!event.tenantId &&
    event.target?.type === "workspace" &&
    event.target.id === event.tenantId &&
    !!event.permission &&
    event.action === event.permission &&
    Object.keys(event.attributes).length === 1 &&
    typeof revision === "string" &&
    /^[1-9][0-9]{0,18}(?![\s\S])/.test(revision) &&
    BigInt(revision) <= 9223372036854775807n
  );
}

// Origin is a trusted internal call path, never a field supplied by a client.
// This validates event semantics; it does not verify an actor or persist anything.
export function validateAuditEvent(
  event: AuditEvent,
  origin: "sdk" | "product",
  custom: (type: string, version: number, attributes: Record<string, unknown>) => boolean,
): void {
  const invalid = () => {
    throw new HeimdallError("invalid_argument");
  };
  if ((origin !== "sdk" && origin !== "product") || !validExecutionActor(event, origin)) invalid();
  if (event.occurredAt > event.recordedAt || attributesWeight(event.attributes) > 32768) invalid();
  if (origin === "product") {
    if (
      !event.eventType.startsWith("product.") ||
      event.source !== "product" ||
      !custom(event.eventType, event.eventVersion, event.attributes)
    )
      invalid();
    return;
  }
  if (event.source === "zitadel" && event.eventType === "heimdall.identity.observed") {
    const { issuer, organizationId, aggregateType, sequence, creationDate } = event.attributes;
    if (
      event.eventVersion !== 1 ||
      event.outcome !== "succeeded" ||
      event.actor.kind !== "unknown" ||
      event.target?.type !== "zitadel_aggregate" ||
      !event.tenantId ||
      Object.keys(event.attributes).length !== 5 ||
      typeof issuer !== "string" ||
      typeof organizationId !== "string" ||
      typeof aggregateType !== "string" ||
      typeof sequence !== "string" ||
      typeof creationDate !== "string" ||
      Date.parse(creationDate) !== event.occurredAt
    )
      invalid();
    return;
  }
  if (
    !Object.hasOwn(auditTypes, event.eventType) ||
    event.eventVersion !== 1 ||
    !auditTypes[event.eventType]!.includes(event.outcome) ||
    event.source === "product" ||
    (Object.keys(event.attributes).length !== 0 && !snapshotRevision(event))
  )
    invalid();
  if (
    (event.outcome === "allow" ||
      (event.eventType === "heimdall.authentication.completed" && event.outcome === "succeeded")) &&
    event.actor.kind !== "user" &&
    event.actor.kind !== "agent"
  )
    invalid();
  if (
    event.eventType.startsWith("heimdall.authorization.") &&
    (!event.decisionId ||
      !event.modelId ||
      !event.manifestVersion ||
      (["allow", "deny"].includes(event.outcome) &&
        ((!event.tenantId && !maintenanceAuditScope(event) && !productAuthorizationScope(event)) ||
          !event.permission)))
  )
    invalid();
  if (
    maintenanceTargetType(event.action) === "managed_export" &&
    (event.eventType.startsWith("heimdall.authorization.") ||
      event.eventType === "heimdall.export.completed") &&
    (event.source !== "sdk" ||
      event.actor.kind !== "user" ||
      !event.operationId ||
      !event.policyVersion ||
      event.target?.type !== "managed_export" ||
      event.target.id !== (event.tenantId ?? "inventory") ||
      (!event.tenantId && event.action === "managed.export.operations") ||
      (event.eventType.startsWith("heimdall.authorization.") && event.permission !== event.action))
  )
    invalid();
  if (
    (event.eventType.startsWith("heimdall.membership.") ||
      event.eventType.startsWith("heimdall.ownership.") ||
      event.eventType.startsWith("heimdall.workspace.retirement.")) &&
    (!event.operationId ||
      !event.tenantId ||
      !event.modelId ||
      !event.manifestVersion ||
      event.actor.kind === "unknown")
  )
    invalid();
  if (
    event.eventType.startsWith("heimdall.workspace.retirement.") &&
    (!event.tenantId ||
      event.source !== "sdk" ||
      event.target?.type !== "workspace" ||
      event.target.id !== event.tenantId ||
      !event.policyVersion)
  )
    invalid();
  if (
    event.eventType === "heimdall.agent_login.completed" &&
    (event.source !== "sdk" ||
      event.tenantId !== null ||
      event.actor.kind !== "unknown" ||
      (event.action !== "agents.begin" && event.action !== "agents.issue") ||
      event.target?.type !== "agent_login" ||
      !sha256Reference(event.target.id) ||
      event.requestId !== event.target.id ||
      event.decisionId ||
      event.operationId ||
      event.permission ||
      !event.policyVersion)
  )
    invalid();
  if (
    event.eventType === "heimdall.policy.completed" &&
    (!event.policyVersion ||
      (agentAdministration.has(event.action ?? "") &&
        (event.source !== "sdk" ||
          event.tenantId !== null ||
          event.actor.kind !== "user" ||
          event.actor.execution ||
          !event.actor.clientId ||
          !event.operationId ||
          !event.decisionId ||
          !event.modelId ||
          !event.manifestVersion ||
          event.permission !== event.action ||
          event.target?.type !== "agent_operation" ||
          !sha256Reference(event.target.id) ||
          !sha256Reference(event.requestId))))
  )
    invalid();
}

const agentAdministration = new Set([
  "agents.register",
  "agents.add_credential",
  "agents.rotate_credential",
  "agents.revoke_credential",
  "agents.disable",
  "agents.status",
  "agents.retry_cleanup",
]);
const sha256Reference = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}(?![\s\S])/.test(value);

function productAuthorizationScope(event: AuditEvent): boolean {
  if (agentAdministration.has(event.action ?? "")) {
    return (
      event.tenantId === null &&
      event.source === "sdk" &&
      event.actor.kind === "user" &&
      !event.actor.execution &&
      !!event.actor.clientId &&
      event.permission === event.action &&
      event.target?.type === "agent_operation" &&
      sha256Reference(event.target.id)
    );
  }
  return (
    event.tenantId === null &&
    event.source === "sdk" &&
    event.actor.kind === "user" &&
    [
      "workspaces.list",
      "workspace.create",
      "workspace.operation.read",
      "workspace.operation.resume",
      "sessions.list",
      "sessions.revoke",
      "sessions.revoke_all",
      "sessions.revoke_by_client",
      "sessions.retry_provider_cleanup",
      "enrollment.public",
    ].includes(event.action ?? "") &&
    event.permission === event.action &&
    typeof event.productId === "string" &&
    event.target?.type === "product" &&
    event.target.id === event.productId
  );
}

export function maintenanceTargetType(action: unknown): string | undefined {
  if (["managed.export.workspaces", "managed.export.operations"].includes(action as string))
    return "managed_export";
  if (
    [
      "audit.retention.retire",
      "audit.hold.administrative.acquire",
      "audit.hold.administrative.release",
      "audit.hold.retry.acquire",
      "audit.hold.retry.release",
    ].includes(action as string)
  )
    return "audit_event";
}
function maintenanceAuditScope(event: AuditEvent): boolean {
  return (
    event.tenantId === null &&
    event.source === "sdk" &&
    event.actor.kind === "user" &&
    !!event.target?.type &&
    event.target.type === maintenanceTargetType(event.action) &&
    !!event.operationId &&
    !!event.policyVersion &&
    event.permission === event.action &&
    event.action !== "managed.export.operations"
  );
}
