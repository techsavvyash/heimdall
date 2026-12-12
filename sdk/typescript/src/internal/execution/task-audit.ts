import { randomUUID } from "node:crypto";
import type { AuditAppend } from "../../runtime.js";
import { validateAuditShape } from "../audit-shape.js";
import { commitAuditEvent } from "../audited-decision.js";
import { sdkVersion } from "../version.js";
import type { ExecutionAudit } from "../execution-audit.js";
import type { ExecutionContext, Scope } from "../delegation/types.js";
import type { Proof } from "./proof-source.js";
import { reference, type Person } from "./proof.js";
import type { HeimdallError } from "../errors.js";

export type AuditOptions = Readonly<{
  append: AuditAppend;
  modelId: string;
  manifestVersion: number;
  policyVersion: string;
}>;
const summary = ({ kind, subject }: Person) => ({ kind, subject });
function verifiedContext(proof: Proof) {
  const a = proof.assignment;
  return {
    mode: a.mode,
    workspaceId: a.workspaceId,
    clientId: a.clientId,
    executionDigest: proof.evidence.proofDigest,
    workloadDigest: reference("workload", a.workloadId, a.spiffeId ?? ""),
    ...(a.credentialId ? { credentialDigest: reference("credential", a.credentialId) } : {}),
  };
}
export function executionAudit(proof: Proof, c: ExecutionContext): ExecutionAudit {
  return {
    ...verifiedContext(proof),
    authority: summary(c.authority),
    ...(c.initiator ? { initiator: summary(c.initiator) } : {}),
    ...(c.instructionId ? { instructionDigest: reference("instruction", c.instructionId) } : {}),
    lineage: c.grantLineage.map((r) => reference("grant", r.id, String(r.revision))),
  };
}
function outcome(error: HeimdallError) {
  switch (error.code) {
    case "forbidden":
    case "unauthenticated":
      return "deny";
    case "cancelled":
    case "outcome_unknown":
      return error.code;
    case "invalid_argument":
      return "invalid";
    default:
      return "unavailable";
  }
}
// A verified workload alone cannot claim the grantor or instruction source.
// Record the intent before any write and attribute a successful bind only after resolution.
export async function recordBinding(
  ports: AuditOptions,
  scope: Scope,
  proof: Proof,
  operationId: string,
) {
  const a = proof.assignment;
  const assignment = {
    ...verifiedContext(proof),
    ...(a.authorityReference
      ? {
          authorityReferenceDigest: reference(
            a.mode === "delegated" ? "grant" : "instruction",
            a.authorityReference,
          ),
        }
      : {}),
  };
  const base = {
    actor: {
      kind: a.actor.kind === "agent" ? "agent" : "user",
      subject: a.actor.subject,
      issuer: a.actor.issuer,
      assignment,
    },
    schemaVersion: 1,
    eventVersion: 1,
    productId: scope.productId,
    environment: scope.environment,
    tenantId: scope.workspaceId,
    target: { type: "execution", id: proof.evidence.proofDigest },
    action: "executions.bind",
    permission: "executions.bind",
    operationId,
    requestId: randomUUID(),
    decisionId: randomUUID(),
    source: "sdk",
    sdkVersion,
    policyVersion: ports.policyVersion,
    modelId: ports.modelId,
    manifestVersion: ports.manifestVersion,
    attributes: {},
  };
  const now = Date.now();
  await commitAuditEvent(
    {
      ...base,
      eventId: randomUUID(),
      occurredAt: now,
      recordedAt: now,
      eventType: "heimdall.authorization.requested",
      outcome: "requested",
    },
    ports.append,
    validateAuditShape,
  );
  return (error?: HeimdallError) => {
    const at = Math.max(now, Date.now());
    const completion = error
      ? { outcome: outcome(error), reasonCode: error.code }
      : { outcome: "allow" };
    return commitAuditEvent(
      {
        ...base,
        eventId: randomUUID(),
        occurredAt: at,
        recordedAt: at,
        eventType: "heimdall.authorization.completed",
        ...completion,
      },
      ports.append,
      validateAuditShape,
    );
  };
}
