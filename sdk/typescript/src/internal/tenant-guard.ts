import type { DecisionActor } from "../runtime.js";
import { createGuard, type Operation, type GuardScope } from "../guard.js";
import type { AuditedAuthentication } from "./audited-authentication.js";
import { createOutboundAuthorization, type OutboundRuntimePorts } from "./outbound-runtime.js";
import { encodeIdentity } from "./identity-encoding.js";
import { HeimdallError } from "./errors.js";
import type { PinnedModel } from "./model-binding.js";

interface Ports {
  auth: AuditedAuthentication;
  scope: GuardScope;
  model: PinnedModel;
  modelId: string;
  manifestVersion: number;
  permissions: Record<string, string>;
  active: (signal: AbortSignal) => Promise<boolean>;
  resource: OutboundRuntimePorts["resource"];
}

export function tenantGuard({
  auth,
  scope,
  model,
  modelId,
  manifestVersion,
  permissions,
  active,
  resource,
}: Ports) {
  const workspace = scope.workspaceId;
  const authorize = createOutboundAuthorization({
    now: Date.now,
    audit: (actor, request, evaluate, signal) =>
      auth.checkPermission(
        actor,
        workspace,
        "guard.attempt",
        modelId,
        manifestVersion,
        evaluate,
        signal,
        undefined,
        { type: "outbound_operation", id: request.operationId },
        false,
        "composite",
      ),
    identity: async (actor) => auth.verifiedActors(actor),
    workspace: (actor: DecisionActor, request, permission, parent, signal) => {
      if (!Object.hasOwn(permissions, permission)) throw new HeimdallError("invalid_argument");
      return auth.checkPermission(
        actor,
        workspace,
        permission,
        modelId,
        manifestVersion,
        async (operation) => {
          if (
            !(await active(operation)) ||
            !(await auth.admitTarget(
              actor,
              { permission },
              operation,
              permission !== request.action,
            ))
          )
            return false;
          const {
            identity: { authority },
          } = auth.verifiedActors(actor);
          return model.check(
            encodeIdentity(authority.issuer, authority.subject),
            workspace,
            permission,
            operation,
          );
        },
        signal,
        parent,
        undefined,
        false,
        "composite",
      );
    },
    resource,
    effect: (actor, evidence, parent, signal) =>
      auth.checkPermission(
        actor,
        workspace,
        "guard.dispatch",
        modelId,
        manifestVersion,
        (operation) => active(operation),
        signal,
        parent,
        {
          type: "outbound_effect",
          id: [evidence.operationId, evidence.effectDigest, evidence.decisionDigest].join("."),
        },
        false,
        "composite",
      ),
  });
  return <I, D, R>(operation: Operation<I, D, R>) => {
    if (!operation || !Object.hasOwn(permissions, operation.action))
      throw new HeimdallError("invalid_argument");
    return createGuard(scope, operation, authorize);
  };
}
