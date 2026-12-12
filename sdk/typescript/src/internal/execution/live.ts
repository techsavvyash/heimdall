import type { Pool } from "pg";
import type {
  ActorRef,
  AuthorityCheck,
  LiveAuthority,
  Scope as WorkspaceScope,
} from "../delegation/types.js";
import {
  actorRef,
  identifier,
  sameActor,
  targetRef,
  validClient,
  validateScope,
} from "../delegation/validation.js";
import { checkCancellation, HeimdallError, redactError } from "../errors.js";
import { encodeIdentity } from "../identity-encoding.js";
import type { PinnedModel } from "../model-binding.js";
import { readMembershipGeneration } from "../postgres/membership-generations.js";
import type { ClientRegistry } from "./client-policy.js";
import type { Scope } from "./proof.js";

type BooleanResult = boolean | Promise<boolean>;

type LiveAuthorityOptions = {
  scope: Scope;
  pool: Pool;
  registry: ClientRegistry;
  model: Pick<PinnedModel, "checkMembership" | "check" | "checkResource">;
  allows: (workspaceId: string, signal: AbortSignal) => BooleanResult;
  active: (actor: ActorRef, workspaceId: string, signal: AbortSignal) => BooleanResult;
  resourceAccess?: (
    workspaceId: string,
    type: string,
    id: string,
    signal: AbortSignal,
  ) => BooleanResult;
  managedResource?: (
    workspaceId: string,
    check: AuthorityCheck,
    signal: AbortSignal,
  ) => Promise<boolean>;
  constrain?: (scope: WorkspaceScope, check: AuthorityCheck, signal: AbortSignal) => BooleanResult;
};

async function liveBoolean(signal: AbortSignal, read: () => BooleanResult): Promise<boolean> {
  checkCancellation(signal);
  try {
    const value = await read();
    checkCancellation(signal);
    if (typeof value === "boolean") return value;
  } catch (error) {
    checkCancellation(signal);
    if (error instanceof HeimdallError) throw redactError(error);
    if (error instanceof DOMException) {
      if (error.name === "AbortError") throw new HeimdallError("cancelled");
      if (error.name === "TimeoutError") throw new HeimdallError("deadline_exceeded");
    }
  }
  throw new HeimdallError("unavailable");
}

function principal(issuer: string, actor: ActorRef): string | undefined {
  if (
    actor.issuer !== issuer ||
    (actor.kind === "agent"
      ? !/^heimdall_agent_[a-f0-9]{32}(?![\s\S])/.test(actor.subject)
      : actor.subject.startsWith("heimdall_agent_"))
  )
    return undefined;
  return encodeIdentity(actor.issuer, actor.subject);
}

export function createLiveAuthority(options: LiveAuthorityOptions): LiveAuthority {
  if (!options) throw new HeimdallError("invalid_argument");
  const { pool, registry, model, allows, active, resourceAccess, managedResource, constrain } =
    options;
  const scope = { ...options.scope };
  if (
    !identifier(scope.productId, 64) ||
    !identifier(scope.environment, 64) ||
    typeof scope.issuer !== "string" ||
    scope.issuer.includes("\0") ||
    !validClient("configured", scope.audience) ||
    typeof pool?.connect !== "function" ||
    typeof registry?.accepts !== "function" ||
    typeof registry.rule !== "function" ||
    typeof model?.checkMembership !== "function" ||
    typeof model.check !== "function" ||
    typeof model.checkResource !== "function" ||
    typeof allows !== "function" ||
    typeof active !== "function" ||
    (resourceAccess !== undefined && typeof resourceAccess !== "function") ||
    (managedResource !== undefined && typeof managedResource !== "function") ||
    (constrain !== undefined && typeof constrain !== "function")
  )
    throw new HeimdallError("invalid_argument");
  encodeIdentity(scope.issuer, "configured");

  function scoped(request: WorkspaceScope): boolean {
    validateScope(request);
    return request.productId === scope.productId && request.environment === scope.environment;
  }

  const eligibility = async (request: WorkspaceScope, input: ActorRef, signal: AbortSignal) => {
    checkCancellation(signal);
    const selected = { ...request };
    if (!scoped(selected)) return 0;
    const actor = actorRef(input);
    const user = principal(scope.issuer, actor);
    if (user === undefined) return 0;
    const { workspaceId } = selected;
    const binding = { ...selected, principal: user };
    const generation = await readMembershipGeneration(pool, binding, signal);
    if (
      generation === 0 ||
      !(await liveBoolean(signal, () => allows(workspaceId, signal))) ||
      !(await liveBoolean(signal, () => active(actor, workspaceId, signal))) ||
      !(await liveBoolean(signal, () => model.checkMembership(user, workspaceId, signal)))
    )
      return 0;
    const after = await readMembershipGeneration(pool, binding, signal);
    return after === generation ? generation : 0;
  };

  return Object.freeze({
    eligibility,
    async check(request: WorkspaceScope, input: AuthorityCheck, signal: AbortSignal) {
      checkCancellation(signal);
      const selected = Object.freeze({ ...request });
      if (!scoped(selected) || input.audience !== scope.audience) return false;
      const { purpose, clientId } = input;
      const actor = Object.freeze(actorRef(input.actor));
      const subject = Object.freeze(actorRef(input.subject));
      const authority = Object.freeze(actorRef(input.authority));
      const recipient =
        input.recipient === undefined ? undefined : Object.freeze(actorRef(input.recipient));
      const initiator =
        input.initiator === undefined ? undefined : Object.freeze(actorRef(input.initiator));
      const target = Object.freeze(targetRef(input.target));
      const subjectKey = principal(scope.issuer, subject);
      const recipientKey = recipient && principal(scope.issuer, recipient);
      if (
        initiator !== undefined &&
        (purpose !== "exercise" ||
          !sameActor(actor, subject) ||
          initiator.subject === actor.subject ||
          !principal(scope.issuer, initiator))
      )
        return false;
      const mode =
        purpose === "independent"
          ? "independent"
          : initiator !== undefined
            ? "instructed"
            : purpose === "exercise" && !sameActor(actor, subject)
              ? "delegated"
              : undefined;
      if (
        !principal(scope.issuer, actor) ||
        !subjectKey ||
        !principal(scope.issuer, authority) ||
        (recipient !== undefined && !recipientKey) ||
        !registry.accepts(clientId, actor.kind, mode)
      )
        return false;
      const rule = registry.rule(clientId, target.permission, target.resourceType);
      if (!rule) return false;
      const { workspaceId } = selected;
      if (!(await liveBoolean(signal, () => allows(workspaceId, signal)))) return false;
      const { resourceType, resourceId } = target;
      const resource = resourceType !== undefined && resourceId !== undefined;
      if (resource && managedResource === undefined) {
        if (
          resourceAccess === undefined ||
          !(await liveBoolean(signal, () =>
            resourceAccess(workspaceId, resourceType, resourceId, signal),
          ))
        )
          return false;
      }
      const workspacePermission = (user: string, permission: string) =>
        liveBoolean(signal, () => model.check(user, workspaceId, permission, signal));
      switch (purpose) {
        case "independent":
          if (recipient || !sameActor(actor, subject) || !sameActor(subject, authority))
            return false;
          break;
        case "exercise":
          if (recipient || !sameActor(subject, authority)) return false;
          if (resource) {
            if (
              managedResource === undefined &&
              !(await liveBoolean(signal, () =>
                model.checkResource(
                  subjectKey,
                  workspaceId,
                  resourceType,
                  resourceId,
                  target.permission,
                  signal,
                ),
              ))
            )
              return false;
          } else if (!(await workspacePermission(subjectKey, target.permission))) {
            return false;
          }
          break;
        case "delegate":
        case "request": {
          const permission = purpose === "delegate" ? rule.delegateWith : rule.requestWith;
          if (
            !permission ||
            !recipient ||
            !recipientKey ||
            !sameActor(actor, subject) ||
            (purpose === "request" && !sameActor(authority, recipient)) ||
            !(await workspacePermission(subjectKey, permission)) ||
            (rule.recipientWith !== undefined &&
              !(await workspacePermission(recipientKey, rule.recipientWith)))
          )
            return false;
          break;
        }
        default:
          return false;
      }
      const check: AuthorityCheck = Object.freeze({
        purpose,
        actor,
        subject,
        authority,
        clientId,
        audience: scope.audience,
        target,
        ...(recipient === undefined ? {} : { recipient }),
        ...(initiator === undefined ? {} : { initiator }),
      });
      if (
        resource &&
        managedResource !== undefined &&
        !(await liveBoolean(signal, () => managedResource(workspaceId, check, signal)))
      )
        return false;
      return (
        constrain === undefined || liveBoolean(signal, () => constrain(selected, check, signal))
      );
    },
  });
}
