import { bounded } from "./internal/cancellation.js";
import { HeimdallError, checkCancellation, redactError } from "./internal/errors.js";
import { encodeIdentity } from "./internal/identity-encoding.js";
import { createResourceRuntime, validRecoveryRequest } from "./internal/resources/runtime.js";
import type {
  Command,
  Incarnation,
  Mutation,
  MutationAudit,
  Options,
  Receipt,
  RecoveryContext,
  ResourceRef,
} from "./internal/resources/types.js";
import type { Principal } from "./runtime.js";

type RecoveryTarget = Readonly<{ workspaceId: string; operationId: string }>;

export type ResourceManagementOptions = Readonly<{
  /** Return the current immutable incarnation of the scoped business record, or null if unavailable to the workspace. */
  lookup(resource: ResourceRef, signal: AbortSignal): Promise<string | null>;
  /** Select the declared user relation for immutable authorship by resource type. */
  creatorRelations?: Readonly<Record<string, string>>;
  /** Independently authorize initialization and retirement. */
  authorizeLifecycle?(
    actor: Principal,
    resource: Incarnation,
    action: "initialize" | "retire",
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Authorize the verified operator to recover this operation in the selected workspace. */
  authorizeRecovery?(
    actor: Principal,
    target: RecoveryTarget,
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Verify deployment evidence that the prior writer and outstanding graph requests have drained. */
  verifyQuiescence?(context: RecoveryContext, proof: string, signal: AbortSignal): Promise<boolean>;
}>;

export type ResourceRetireInput = Readonly<{
  incarnation: string;
  idempotencyKey: string;
}>;
export type ResourceInitializeInput = ResourceRetireInput &
  Readonly<{
    /** Exclusive Unix millisecond deadline for the positive creator assignment. */
    expiresAt?: number;
  }>;
export type ResourceRevokeInput = ResourceRetireInput &
  Readonly<{
    relation: string;
    /** Supply a verified-directory identity for a direct relation. Omit it for a scoped workspace-members relation. */
    target?: Readonly<{ issuer: string; subject: string }>;
  }>;
export type ResourceGrantInput = ResourceRevokeInput &
  Readonly<{
    /** Exclusive Unix millisecond deadline for the grant. */
    expiresAt?: number;
  }>;
export type ResourceRecoveryInput = Readonly<{ operationId: string; proof: string }>;
export type ResourceMutationStatus = Receipt;

type Call = Readonly<{ signal: AbortSignal }>;
type Actors = {
  verify(
    actor: Principal,
    workspaceId: string,
    action: Mutation["kind"],
    signal: AbortSignal,
  ): Promise<string>;
  authorize(actor: Principal, command: Command, signal: AbortSignal): Promise<boolean>;
  verifyRecovery?(actor: Principal, target: RecoveryTarget, signal: AbortSignal): Promise<string>;
  audit(actor: Principal, event: MutationAudit, signal: AbortSignal): Promise<void>;
};

export function createResourceAdministration(
  base: Omit<Options, "authorize" | "audit">,
  actors: Actors,
) {
  function bind(actor: Principal) {
    return createResourceRuntime({
      ...base,
      authorize: (command, signal) => actors.authorize(actor, command, signal),
      audit: (event, signal) => actors.audit(actor, event, signal),
    });
  }

  function requestSignal(call: Call): AbortSignal {
    if (!(call?.signal instanceof AbortSignal)) throw new HeimdallError("invalid_argument");
    return call.signal;
  }

  function verify(action: (signal: AbortSignal) => Promise<string>, signal: AbortSignal) {
    return bounded(action, signal).catch((error: unknown) => {
      if (error instanceof HeimdallError) throw redactError(error);
      throw new HeimdallError("unavailable");
    });
  }

  const verifyRecovery = actors.verifyRecovery;
  return Object.freeze({
    forResource(input: ResourceRef) {
      const ref = Object.freeze({ workspaceId: input.workspaceId, type: input.type, id: input.id });
      async function mutate(
        actor: Principal,
        kind: Mutation["kind"],
        input: ResourceGrantInput | ResourceInitializeInput,
        call: Call,
      ): Promise<ResourceMutationStatus> {
        const signal = requestSignal(call);
        if (!input || typeof input !== "object") throw new HeimdallError("invalid_argument");
        const { incarnation, idempotencyKey } = input;
        const relation = "relation" in input ? input.relation : undefined;
        const target =
          "target" in input && input.target !== undefined
            ? encodeIdentity(input.target?.issuer, input.target?.subject)
            : undefined;
        const expiresAt = input.expiresAt;
        const user = await verify((s) => actors.verify(actor, ref.workspaceId, kind, s), signal);
        return bind(actor).mutate(
          ref,
          {
            kind,
            actor: user,
            incarnation,
            idempotencyKey,
            ...(relation === undefined ? {} : { relation }),
            ...(target === undefined ? {} : { target }),
            ...(expiresAt === undefined ? {} : { expiresAt }),
          },
          signal,
        );
      }

      return Object.freeze({
        initialize(actor: Principal, input: ResourceInitializeInput, call: Call) {
          return mutate(actor, "initialize", input, call);
        },
        grant(actor: Principal, input: ResourceGrantInput, call: Call) {
          return mutate(actor, "grant", input, call);
        },
        revoke(actor: Principal, input: ResourceRevokeInput, call: Call) {
          return mutate(actor, "revoke", input, call);
        },
        retire(actor: Principal, input: ResourceRetireInput, call: Call) {
          return mutate(actor, "retire", input, call);
        },
      });
    },
    ...(verifyRecovery
      ? {
          async recover(
            workspaceId: string,
            actor: Principal,
            input: ResourceRecoveryInput,
            call: Call,
          ): Promise<ResourceMutationStatus> {
            const signal = requestSignal(call);
            if (!input || typeof input !== "object") throw new HeimdallError("invalid_argument");
            const { operationId, proof } = input;
            if (!validRecoveryRequest(workspaceId, operationId, proof))
              throw new HeimdallError("invalid_argument");
            const target = Object.freeze({ workspaceId, operationId });
            const user = await verify((s) => verifyRecovery(actor, target, s), signal);
            checkCancellation(signal);
            return bind(actor).recover(workspaceId, operationId, user, proof, signal);
          },
        }
      : {}),
  });
}
