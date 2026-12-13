import { randomUUID } from "node:crypto";
import { AuditedDecision } from "../audited-decision.js";
import { validateAuditShape } from "../audit-shape.js";
import { sdkVersion } from "../version.js";
import { bounded } from "../cancellation.js";
import { normalizePolicy } from "../sign-in/enrollment.js";
import type { EnrollmentAudit, PolicyScope, SignInPolicy } from "../sign-in/types.js";
import { validateEnterpriseEvidence, type EnterpriseEvidence } from "../enterprise-evidence.js";
import { checkCancellation, HeimdallError } from "../errors.js";
import type { IdentityOptions, Ports } from "./types.js";

export async function currentPolicy(
  ports: Ports,
  options: IdentityOptions,
  scope: PolicyScope,
  signal: AbortSignal,
): Promise<SignInPolicy> {
  const read = await bounded((s) => options.policy(Object.freeze({ ...scope }), s), signal);
  const workspaceId = scope.workspaceId;
  const required =
    workspaceId && ports.tenantSSO
      ? await bounded((s) => ports.tenantSSO!(workspaceId, s), signal)
      : null;
  let policy = normalizePolicy(read, workspaceId).policy;
  if (required !== null) {
    if (!required) throw new HeimdallError("unavailable");
    const current = policy.sso;
    if (
      current &&
      (current.organizationId !== required.organizationId ||
        current.providerId !== required.providerId ||
        current.protocol !== required.protocol ||
        current.policyVersion !== required.policyVersion)
    )
      throw new HeimdallError("unavailable");
    policy = normalizePolicy(
      {
        ...policy,
        sso: {
          ...required,
          maxAgeMs: Math.min(current?.maxAgeMs ?? required.maxAgeMs, required.maxAgeMs),
        },
      },
      workspaceId,
    ).policy;
  }
  const rule = policy.enrollment;
  const roles =
    rule.kind === "public"
      ? []
      : rule.kind === "verified-domain"
        ? rule.domains.map((d) => d.role)
        : rule.roles;
  if (roles.some((role) => role === ports.ownerRole || !ports.roles.has(role)))
    throw new HeimdallError("unavailable");
  return policy;
}

// A product session established outside a workspace must still meet the
// destination's current SSO and directory restrictions on every entry.
export async function checkWorkspace(
  ports: Ports,
  options: IdentityOptions,
  workspaceId: string,
  clientId: string,
  subject: string,
  enterprise: EnterpriseEvidence | undefined,
  signal: AbortSignal,
) {
  const scope: PolicyScope = { ...ports.scope, workspaceId, clientId, intent: "sign-in" };
  const policy = await currentPolicy(ports, options, scope, signal);
  if (policy.sso)
    validateEnterpriseEvidence(
      enterprise ?? null,
      { ...ports.scope, subject, clientId, tenantId: workspaceId, ...policy.sso },
      Date.now(),
      policy.sso.maxAgeMs,
    );
  if (policy.enrollment.kind !== "scim-only") return;
  if (!options.readDirectory) throw new HeimdallError("unavailable");
  const { organizationId } = policy.enrollment;
  const status = await bounded(
    (s) => options.readDirectory!(Object.freeze(scope), organizationId, subject, s),
    signal,
  );
  checkCancellation(signal);
  if (
    !status ||
    status.state !== "active" ||
    status.organizationId !== organizationId ||
    status.issuer !== scope.issuer ||
    status.subject !== subject ||
    typeof status.externalId !== "string" ||
    !status.externalId
  )
    throw new HeimdallError("unauthenticated");
}

export async function auditEligibility(ports: Ports, event: EnrollmentAudit, signal: AbortSignal) {
  const { productId, environment } = ports.scope;
  const now = Date.now();
  const action = "enrollment." + event.policy.replaceAll("-", "_");
  const decision = new AuditedDecision(productId, environment, ports.append, validateAuditShape);
  const workspace = event.scope.workspaceId;
  try {
    await decision.run(
      {
        schemaVersion: 1,
        eventId: "pending",
        eventType: "heimdall.authorization.requested",
        eventVersion: 1,
        occurredAt: now,
        recordedAt: now,
        productId,
        environment,
        tenantId: workspace ?? null,
        actor: { kind: "user", ...event.identity },
        target: workspace
          ? { type: "workspace", id: workspace }
          : { type: "product", id: productId },
        action,
        permission: action,
        outcome: "requested",
        requestId: randomUUID(),
        source: "sdk",
        sdkVersion,
        attributes: {},
        decisionId: "pending",
        modelId: ports.modelId,
        manifestVersion: ports.manifestVersion,
        policyVersion: event.policyRevision,
      },
      async () => {
        if (event.outcome === "unavailable") throw new HeimdallError("unavailable");
        return event.outcome === "eligible";
      },
      signal,
    );
  } catch (error) {
    if (
      event.outcome === "unavailable" &&
      error instanceof HeimdallError &&
      error.code === "unavailable"
    )
      return;
    throw error;
  }
}
