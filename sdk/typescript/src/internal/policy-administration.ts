import { randomUUID, createHash } from "node:crypto";
import type { Principal, AuditAppend } from "../runtime.js";
import type { AuditedAuthentication } from "./audited-authentication.js";
import { commitAuditEvent } from "./audited-decision.js";
import { validateAuditShape } from "./audit-shape.js";
import { encodeIdentity } from "./identity-encoding.js";
import { HeimdallError, checkCancellation } from "./errors.js";
import type { PinnedModel } from "./model-binding.js";
import { sdkVersion } from "./version.js";

type Options = {
  auth: AuditedAuthentication;
  productId: string;
  environment: string;
  issuer: string;
  modelId: string;
  manifestVersion: number;
  policyVersion: string;
  model: Pick<PinnedModel, "checkMembership">;
  append: AuditAppend;
};

// Client admission, fresh membership and product authorization are separate.
// Recovery uses live membership while the ordinary workspace gate is closed.
export function policyAdministration(options: Options) {
  const {
    auth,
    productId,
    environment,
    issuer,
    modelId,
    manifestVersion,
    policyVersion,
    model,
    append,
  } = options;
  return {
    async verify(
      actor: Principal,
      workspaceId: string,
      action: string,
      signal: AbortSignal,
      authorize?: (operation: AbortSignal) => Promise<boolean>,
    ) {
      const allowed = await auth.checkPermission(
        actor,
        workspaceId,
        action,
        modelId,
        manifestVersion,
        async (operation) => {
          if (actor.kind !== "human" || actor.issuer !== issuer || !actor.clientId) return false;
          const member = await model.checkMembership(
            encodeIdentity(actor.issuer, actor.subject),
            workspaceId,
            operation,
          );
          if (!member || !authorize) return member;
          checkCancellation(operation);
          const approved = await authorize(operation);
          checkCancellation(operation);
          return approved === true;
        },
        signal,
      );
      if (!allowed) throw new HeimdallError("forbidden");
      return encodeIdentity(actor.issuer, actor.subject);
    },
    async audit(
      actor: Principal,
      workspaceId: string,
      action: string,
      phase: string,
      operationId: string | undefined,
      details: readonly unknown[],
    ) {
      const now = Date.now();
      const digest = createHash("sha256")
        .update(JSON.stringify([productId, environment, workspaceId, action, ...details]))
        .digest("hex");
      await commitAuditEvent(
        {
          schemaVersion: 1,
          eventId: randomUUID(),
          eventType: "heimdall.policy.completed",
          eventVersion: 1,
          occurredAt: now,
          recordedAt: now,
          productId,
          environment,
          tenantId: workspaceId,
          actor: auth.auditActor(actor),
          target: { type: "managed_policy", id: digest },
          action: action + "." + phase,
          outcome: phase === "failed" || phase === "denied" ? "failed" : "succeeded",
          requestId: randomUUID(),
          source: "sdk",
          sdkVersion,
          attributes: {},
          ...(operationId ? { operationId } : {}),
          modelId,
          manifestVersion,
          policyVersion,
        },
        append,
        validateAuditShape,
      );
    },
  };
}
