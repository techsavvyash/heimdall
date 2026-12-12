import type {
  GuardAuthorization,
  GuardAuthorize,
  GuardCheck,
  GuardEvidence,
  GuardIdentity,
} from "../guard.js";
import type { DecisionActor } from "../runtime.js";
import { checkCancellation, HeimdallError } from "./errors.js";
import { token } from "./outbound/binding.js";

type Request = Parameters<GuardAuthorize>[1];
type CheckDecision = Awaited<ReturnType<GuardAuthorization["check"]>>;

export interface OutboundRuntimePorts {
  readonly audit: (
    actor: DecisionActor,
    request: Request,
    evaluate: (signal: AbortSignal, parentDecisionId: string) => Promise<boolean>,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly workspace: (
    actor: DecisionActor,
    request: Request,
    permission: string,
    parentDecisionId: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly resource: (
    actor: DecisionActor,
    request: Request,
    check: GuardCheck,
    parentDecisionId: string,
    signal: AbortSignal,
  ) => Promise<CheckDecision>;
  readonly identity: (
    actor: DecisionActor,
    request: Request,
    signal: AbortSignal,
  ) => Promise<{ readonly identity: GuardIdentity; readonly authenticatedAt?: number }>;
  readonly effect: (
    actor: DecisionActor,
    evidence: GuardEvidence,
    parentDecisionId: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly now: () => number;
}

function checked(allowed: boolean): boolean {
  if (typeof allowed !== "boolean") throw new HeimdallError("unavailable");
  return allowed;
}

export function createOutboundAuthorization(ports: OutboundRuntimePorts): GuardAuthorize {
  const { audit, effect, identity, now, resource, workspace } = ports;
  return async (actor, request, evaluate, caller) => {
    checkCancellation(caller);
    return await audit(
      actor,
      request,
      async (signal, parent) => {
        if (!token(parent)) throw new HeimdallError("audit_unavailable");
        checkCancellation(signal);
        if (!checked(await workspace(actor, request, request.action, parent, signal))) return false;
        checkCancellation(signal);
        const verified = await identity(actor, request, signal);
        const evidence = await evaluate({
          ...verified,
          now,
          signal,
          async check(check, operation) {
            checkCancellation(operation);
            if (check.resource) return await resource(actor, request, check, parent, operation);
            if (check.attributes !== undefined) throw new HeimdallError("invalid_argument");
            return {
              allowed: checked(
                await workspace(actor, request, check.permission, parent, operation),
              ),
            };
          },
        });
        checkCancellation(signal);
        // The named action may have changed while the effect and approvals were checked.
        if (!checked(await workspace(actor, request, request.action, parent, signal))) return false;
        checkCancellation(signal);
        const allowed = checked(await effect(actor, evidence, parent, signal));
        checkCancellation(signal);
        return allowed;
      },
      caller,
    );
  };
}
