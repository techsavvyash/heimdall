import { randomUUID } from "node:crypto";
import type { AuditAppend, DecisionActor } from "../../runtime.js";
import type { AuditedAuthentication } from "../audited-authentication.js";
import { bounded, commitAuditEvent, known } from "../audited-decision.js";
import { validateAuditShape } from "../audit-shape.js";
import type { Engine } from "../delegation/engine.js";
import type {
  AuthorizeInstruction,
  Caller,
  CreateGrant,
  ExecutionEvidence,
  OperationReceipt,
  RestrictGrant,
  RevokeGrant,
} from "../delegation/types.js";
import { identifier, validClient } from "../delegation/validation.js";
import { checkCancellation, HeimdallError } from "../errors.js";
import { sdkVersion } from "../version.js";
import type { Scope } from "./proof.js";

type Call<T> = (
  actor: DecisionActor,
  input: Omit<T, "caller">,
  request: { signal: AbortSignal },
) => Promise<OperationReceipt>;

export type Handoffs = Readonly<{
  delegations: Readonly<{
    create: Call<CreateGrant>;
    restrict: Call<RestrictGrant>;
    revoke: Call<RevokeGrant>;
  }>;
  instructions: Readonly<{ authorize: Call<AuthorizeInstruction> }>;
}>;

type Options = {
  scope: Scope;
  auth: AuditedAuthentication;
  engine: Engine;
  modelId: string;
  manifestVersion: number;
  policyVersion: string;
  append: AuditAppend;
  evidence: (actor: DecisionActor) => ExecutionEvidence | undefined;
};

type Outcome = { receipt: OperationReceipt } | { failure: HeimdallError };

function callerFor(options: Options, actor: DecisionActor, workspaceId: string): Caller {
  const { issuer, subject, clientId, kind } = actor;
  const { audience } = options.scope;
  const evidence = options.evidence(actor);
  if (
    issuer !== options.scope.issuer ||
    (kind !== "human" && kind !== "agent") ||
    !clientId ||
    !validClient(clientId, audience) ||
    "execution" in actor !== (evidence !== undefined) ||
    (!evidence && kind !== "human")
  )
    throw new HeimdallError("unauthenticated");
  if (
    evidence &&
    (!("execution" in actor) ||
      actor.execution.workspaceId !== workspaceId ||
      actor.execution.mode !== evidence.mode)
  )
    throw new HeimdallError("forbidden");
  return {
    actor: { issuer, subject, kind },
    clientId,
    audience,
    ...(evidence ? { execution: evidence } : {}),
  };
}

export function createHandoffs(options: Options, workspaceId: string): Handoffs {
  const { auth, engine, modelId, manifestVersion, policyVersion, append } = options;
  const scope = {
    productId: options.scope.productId,
    environment: options.scope.environment,
    workspaceId,
  };

  function wrap<T extends { caller: Caller; operationId: string }>(
    action: string,
    target: (input: Omit<T, "caller">) => { type: string; id: string },
    apply: (command: T, signal: AbortSignal) => Promise<OperationReceipt>,
  ): Call<T> {
    return async (actor, input, request) => {
      if (!(request?.signal instanceof AbortSignal) || !identifier(workspaceId) || !input)
        throw new HeimdallError("invalid_argument");
      const { signal } = request;
      checkCancellation(signal);
      if (!auth.owns(actor)) throw new HeimdallError("unauthenticated");

      let command: Omit<T, "caller">;
      try {
        command = structuredClone(input);
      } catch {
        throw new HeimdallError("invalid_argument");
      }
      const operationId = command.operationId;
      const record = target(command);
      let result: Promise<Outcome> | undefined;
      let stopped = false;
      let allowed = false;
      let decisionFailure: HeimdallError | undefined;
      try {
        allowed = await auth.checkPermission(
          actor,
          workspaceId,
          action,
          modelId,
          manifestVersion,
          async (operation) => {
            checkCancellation(operation);
            if (stopped || result) throw new HeimdallError("cancelled");
            if (!identifier(operationId) || !identifier(record.id))
              throw new HeimdallError("invalid_argument");
            const caller = callerFor(options, actor, workspaceId);
            result = apply({ ...command, caller } as T, operation).then(
              (receipt) => ({ receipt }),
              (error: unknown) => ({ failure: known(error) }),
            );
            const outcome = await result;
            if ("failure" in outcome) throw outcome.failure;
            return true;
          },
          signal,
          undefined,
          undefined,
          false,
          "composite",
        );
      } catch (error) {
        decisionFailure = known(error);
      } finally {
        // The decision can stop waiting before the database acknowledgement.
        stopped = true;
      }
      if (!result) throw decisionFailure ?? new HeimdallError("forbidden");
      const uncertain = () => new HeimdallError("outcome_unknown", operationId);
      const outcome = await bounded(() => result!, AbortSignal.timeout(5000)).catch(() => ({
        failure: uncertain(),
      }));
      const succeeded = "receipt" in outcome;
      const unknown = !succeeded && outcome.failure.code === "outcome_unknown";
      const now = Date.now();
      try {
        await commitAuditEvent(
          {
            schemaVersion: 1,
            eventId: randomUUID(),
            eventType: "heimdall.policy.completed",
            eventVersion: 1,
            occurredAt: now,
            recordedAt: now,
            productId: scope.productId,
            environment: scope.environment,
            tenantId: workspaceId,
            actor: auth.auditActor(actor),
            target: record,
            action,
            outcome: succeeded ? "succeeded" : "failed",
            ...(!succeeded ? { reasonCode: outcome.failure.code } : {}),
            requestId: randomUUID(),
            source: "sdk",
            sdkVersion,
            attributes: {},
            operationId,
            modelId,
            manifestVersion,
            policyVersion,
          },
          append,
          validateAuditShape,
        );
      } catch (error) {
        throw succeeded || unknown ? uncertain() : error;
      }
      if (unknown || (succeeded && (!allowed || decisionFailure || signal.aborted)))
        throw uncertain();
      if (decisionFailure) throw decisionFailure;
      if (!succeeded) throw outcome.failure;
      return outcome.receipt;
    };
  }

  const grant = (input: { grantId: string }) => ({ type: "delegation", id: input.grantId });
  return Object.freeze({
    delegations: Object.freeze({
      create: wrap<CreateGrant>("delegation.create", grant, (command, signal) =>
        engine.createGrant(scope, command, signal),
      ),
      restrict: wrap<RestrictGrant>("delegation.restrict", grant, (command, signal) =>
        engine.restrictGrant(scope, command, signal),
      ),
      revoke: wrap<RevokeGrant>("delegation.revoke", grant, (command, signal) =>
        engine.revokeGrant(scope, command, signal),
      ),
    }),
    instructions: Object.freeze({
      authorize: wrap<AuthorizeInstruction>(
        "instruction.authorize",
        (input) => ({ type: "instruction", id: input.instructionId }),
        (command, signal) => engine.authorizeInstruction(scope, command, signal),
      ),
    }),
  });
}
