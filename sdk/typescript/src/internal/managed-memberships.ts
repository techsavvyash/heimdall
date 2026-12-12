import {
  membershipList,
  type MemberPage,
  type MemberQuery,
  type MembershipDirectory,
} from "./membership-directory.js";
import { encodeIdentity } from "./identity-encoding.js";
import { randomUUID } from "node:crypto";
import type { IdentityGate, Principal } from "../runtime.js";
import type { AuditedAuthentication } from "./audited-authentication.js";
import type { PinnedModel } from "./model-binding.js";
import { HeimdallError, checkCancellation } from "./errors.js";
import { planOwnershipTransfer } from "./ownership-transfer.js";
import { planMembership } from "./membership-mutation.js";
import { planOwnerChange } from "./owner-change.js";
import {
  intentDigests,
  ownerChangeKinds,
  type Intent,
  type OwnerChangeKind,
} from "./operations.js";
import { DirectoryEnrollmentCall } from "./postgres/directory-enrollment-admission.js";
import type { ManagedOperation, OperationRecords } from "./postgres/operations.js";
import type { WorkspaceRecords } from "./postgres/workspaces.js";

export type MembershipInput = Readonly<{
  target: Readonly<Intent["target"]>;
  idempotencyKey: string;
  /** Require the current direct roles to match this snapshot before dispatch. */
  expectedDirectRoles?: readonly string[];
}>;
type RolesInput = MembershipInput & { readonly roles: readonly string[] };
export type MembershipImportInput = Readonly<{
  target: Readonly<Intent["target"]>;
  roles: readonly string[];
  idempotencyKey: string;
}>;
export type MembershipImportPolicy = (
  scope: Readonly<{
    productId: string;
    environment: string;
    workspaceId: string;
    actor: Readonly<Intent["actor"]>;
    target: MembershipImportInput["target"];
    roles: MembershipImportInput["roles"];
  }>,
  signal: AbortSignal,
) => Promise<boolean>;
type Call = { signal: AbortSignal };

// Only the internal sign-in path adds this further restriction to the existing
// managed grant. Public invitation calls still require a product-owned claim.
export class EnrollmentOperation {
  constructor(
    readonly signal: AbortSignal,
    readonly validUntil: number,
    readonly current: (signal: AbortSignal) => Promise<boolean>,
  ) {}
}
export type MembershipStatus = Readonly<{
  operationId: string;
  workspaceId: string;
  status: "confirmed" | "pending";
  reason?: "recovery_required";
}>;
export type WorkspaceRetirementInput = Readonly<{ idempotencyKey: string }>;
export type WorkspaceRetirementStatus = Readonly<
  Omit<MembershipStatus, "status"> & { status: "retired" | "pending" }
>;
export type WorkspaceRetirementPolicy = (
  actor: Principal,
  workspaceId: string,
  signal: AbortSignal,
) => Promise<boolean>;
type RetireWorkspace = (
  actor: Principal,
  input: WorkspaceRetirementInput,
  call: Call,
) => Promise<WorkspaceRetirementStatus>;
export type Memberships = Readonly<{
  list(actor: Principal, query: MemberQuery): Promise<MemberPage>;
  /** Import exact direct roles using a verified operator bearer and deployment policy. */
  importMember(
    operatorBearer: string,
    input: MembershipImportInput,
    call: Call,
  ): Promise<MembershipStatus>;
  grantOwner(actor: Principal, input: MembershipInput, call: Call): Promise<MembershipStatus>;
  revokeOwner(actor: Principal, input: MembershipInput, call: Call): Promise<MembershipStatus>;
  removeOwner(actor: Principal, input: MembershipInput, call: Call): Promise<MembershipStatus>;
  importOwner(
    operatorBearer: string,
    input: MembershipInput,
    call: Call,
  ): Promise<MembershipStatus>;
  authorizeInvitation(actor: Principal, input: RolesInput, call: Call): Promise<void>;
  /** The product must first claim a durable, recipient-bound invitation. */
  acceptInvitation(
    recipient: Principal,
    inviter: Intent["actor"],
    input: RolesInput,
    call: Call,
  ): Promise<MembershipStatus>;
  add(actor: Principal, input: RolesInput, call: Call): Promise<MembershipStatus>;
  assignRoles(actor: Principal, input: RolesInput, call: Call): Promise<MembershipStatus>;
  transferOwnership(
    actor: Principal,
    input: MembershipInput,
    call: Call,
  ): Promise<MembershipStatus>;
  remove(actor: Principal, input: MembershipInput, call: Call): Promise<MembershipStatus>;
}>;

function status(op: ManagedOperation): MembershipStatus {
  return {
    operationId: op.operationId,
    workspaceId: op.workspaceId,
    status: op.state === "completed" ? "confirmed" : "pending",
    ...(op.state === "uncertain" || op.state === "dispatching"
      ? { reason: "recovery_required" }
      : {}),
  };
}

export function managedMemberships(
  workspaceId: string,
  config: {
    productId: string;
    environment: string;
    issuer: string;
    manifestVersion: number;
    openfga: { storeId: string; modelId: string };
  },
  ownerRole: string,
  policyVersion: string,
  records: OperationRecords,
  workspaces: Pick<WorkspaceRecords, "get">,
  auth: AuditedAuthentication,
  model: PinnedModel,
  gate: IdentityGate,
  authorizeImport?: MembershipImportPolicy,
  ownership?: { authorizeImport: MembershipImportPolicy | undefined },
  authorizeRetirement?: WorkspaceRetirementPolicy,
  directory?: {
    policy: MembershipDirectory;
    allows(id: string, signal: AbortSignal): Promise<boolean>;
  },
  activation?: {
    boundIdentity: boolean;
    requireRoleBinding?: (
      workspace: string,
      revision: string,
      signal: AbortSignal,
    ) => Promise<void>;
  },
): { memberships: Memberships; retire: RetireWorkspace } {
  async function mutate(
    kind:
      | "add_member"
      | "assign_roles"
      | "remove_member"
      | "transfer_owner"
      | "retire_workspace"
      | OwnerChangeKind,
    principal: Awaited<ReturnType<AuditedAuthentication["verifyMembershipOperator"]>>,
    input: MembershipInput | RolesInput,
    call: Call,
    inviter?: Intent["actor"],
    authorizeOnly = false,
    importing = false,
  ): Promise<MembershipStatus | undefined> {
    if (!(call?.signal instanceof AbortSignal) || !input?.target)
      throw new HeimdallError("invalid_argument");
    const signal = AbortSignal.any([call.signal, AbortSignal.timeout(30000)]);
    checkCancellation(signal);
    if (!auth.owns(principal)) throw new HeimdallError("unauthenticated");
    const roles = "roles" in input && Array.isArray(input.roles) ? [...input.roles] : [];
    if (
      input.expectedDirectRoles !== undefined &&
      (!Array.isArray(input.expectedDirectRoles) ||
        (kind !== "assign_roles" && kind !== "remove_member"))
    )
      throw new HeimdallError("invalid_argument");
    const expected =
      input.expectedDirectRoles === undefined ? undefined : [...input.expectedDirectRoles];
    if (
      ((kind === "add_member" || kind === "assign_roles") &&
        !Array.isArray((input as RolesInput).roles)) ||
      input.target.issuer !== config.issuer
    )
      throw new HeimdallError("invalid_argument");
    const actor = { issuer: principal.issuer, subject: principal.subject };
    const intent: Intent = {
      schemaVersion: 1,
      productId: config.productId,
      environment: config.environment,
      kind,
      workspaceId,
      actor,
      target: { issuer: input.target.issuer, subject: input.target.subject },
      name: "",
      roles,
      manifestVersion: config.manifestVersion,
    };
    if (
      inviter &&
      (inviter.issuer !== config.issuer ||
        actor.issuer !== intent.target.issuer ||
        actor.subject !== intent.target.subject)
    )
      throw new HeimdallError("forbidden");
    const sponsor = inviter && { ...inviter };
    if (sponsor) encodeIdentity(sponsor.issuer, sponsor.subject);
    const eligibility = sponsor && call instanceof EnrollmentOperation ? call : null;
    const key = input.idempotencyKey;
    intentDigests(intent, key, importing);
    let existing: ManagedOperation | null = null;
    let revision = "";
    let apply: Awaited<ReturnType<typeof planMembership>> | undefined;
    const retiring = kind === "retire_workspace";
    const ownerChange = ownerChangeKinds.some((choice) => choice === kind);
    const importingOwner = kind === "import_owner";
    const policy = importingOwner ? ownership?.authorizeImport : authorizeImport;
    const allowed = await auth.checkPermission(
      principal,
      workspaceId,
      importing
        ? "membership.import"
        : authorizeOnly
          ? "invitation.issue"
          : sponsor
            ? "invitation.accept"
            : kind === "transfer_owner"
              ? "ownership.transfer"
              : retiring
                ? "workspace.retire"
                : (ownerChange ? "ownership." : "membership.") + kind,
      config.openfga.modelId,
      config.manifestVersion,
      async (operation) => {
        if (ownerChange && !ownership) return false;
        if (
          (importing || importingOwner) &&
          (!policy ||
            (await policy(
              Object.freeze({
                productId: config.productId,
                environment: config.environment,
                workspaceId,
                actor: Object.freeze({ ...actor }),
                target: Object.freeze({ ...intent.target }),
                roles: Object.freeze(importingOwner ? [ownerRole] : [...roles].sort()),
              }),
              operation,
            )) !== true)
        )
          return false;
        if (!authorizeOnly) existing = await records.findIntent(intent, key, operation, importing);
        if (existing && existing.state !== "pending")
          return eligibility ? eligibility.current(operation) : true;
        const workspace = await workspaces.get(workspaceId, operation);
        if (!workspace) return false;
        if (workspace.mutationBlocked !== !!existing) {
          if (activation?.boundIdentity) throw new HeimdallError("unavailable");
          return false;
        }
        if (workspace.lifecycle !== "active" && !(retiring && workspace.lifecycle === "suspended"))
          return false;
        if (activation?.requireRoleBinding)
          await activation.requireRoleBinding(workspaceId, workspace.revision, operation);
        if (sponsor && (await gate.check(sponsor, operation)) !== false) return false;
        revision = workspace.revision;
        if (retiring) {
          if (
            principal.kind !== "human" ||
            !authorizeRetirement ||
            (await authorizeRetirement(principal as Principal, workspaceId, operation)) !== true ||
            !(await model.checkRole(
              encodeIdentity(actor.issuer, actor.subject),
              workspaceId,
              ownerRole,
              operation,
            ))
          )
            return false;
          apply = (operationId, signal) => model.purgeWorkspace(workspaceId, operationId, signal);
          return true;
        }
        apply =
          kind === "transfer_owner"
            ? await planOwnershipTransfer(model, ownerRole, intent, operation)
            : ownerChange
              ? await planOwnerChange(model, ownerRole, intent, operation)
              : await planMembership(
                  model,
                  ownerRole,
                  sponsor ? { ...intent, actor: sponsor } : intent,
                  operation,
                  !importing,
                  expected,
                );
        return eligibility ? eligibility.current(operation) : true;
      },
      signal,
      undefined,
      undefined,
      importing || importingOwner,
    );
    if (!allowed) throw new HeimdallError("forbidden");
    if (authorizeOnly) return;
    if (eligibility && Date.now() >= eligibility.validUntil) throw new HeimdallError("forbidden");
    const requestId = randomUUID();
    function metadata(floor = 0) {
      const now = Math.max(Date.now(), floor);
      return {
        requestId,
        policyVersion,
        eventId: randomUUID(),
        occurredAt: now,
        recordedAt: now,
        nextAttemptAt: now,
      };
    }
    let op: ManagedOperation | null = existing;
    const operationId = randomUUID();
    if (!op) {
      op = await records.beginMembership(
        JSON.stringify(intent),
        key,
        {
          workspaceId,
          operationId,
          ...metadata(),
        },
        revision,
        signal,
        importing,
        call instanceof DirectoryEnrollmentCall ? call : undefined,
      );
      if (op.operationId !== operationId) return status(op);
    }
    async function advance(before: ManagedOperation, transition: string) {
      return records.advance(
        before.operationId,
        actor,
        before.generation,
        transition,
        metadata(before.updatedAt),
        signal,
      );
    }
    try {
      if (op.state === "pending" && apply) {
        op = await advance(op, "dispatch");
        try {
          await apply(op.operationId, signal);
        } catch {
          if (!signal.aborted) op = await advance(op, "uncertain");
          return status(op);
        }
        op = await advance(op, "confirm");
      }
      if (op.state === "confirmed") op = await advance(op, "complete");
      return status(op);
    } catch (error) {
      if (error instanceof HeimdallError && error.code === "conflict" && !signal.aborted) {
        const current = await records.get(op.operationId, actor, signal);
        if (current && current.generation !== op.generation) return status(current);
      }
      throw error;
    }
  }
  const execute = async (...args: Parameters<typeof mutate>) => (await mutate(...args))!;
  const memberships: Memberships = Object.freeze({
    list: membershipList(
      workspaceId,
      config,
      policyVersion,
      ownerRole,
      workspaces,
      auth,
      model,
      directory,
    ),
    async importMember(operatorBearer, input, call) {
      if (!(call?.signal instanceof AbortSignal)) throw new HeimdallError("invalid_argument");
      const signal = AbortSignal.any([call.signal, AbortSignal.timeout(30_000)]);
      checkCancellation(signal);
      if (!input?.target || !Array.isArray(input.roles))
        throw new HeimdallError("invalid_argument");
      const desired = {
        target: { issuer: input.target.issuer, subject: input.target.subject },
        roles: [...input.roles],
        idempotencyKey: input.idempotencyKey,
      };
      const operator = await auth.verifyMembershipOperator(operatorBearer, signal);
      return execute("add_member", operator, desired, { signal }, undefined, false, true);
    },
    async importOwner(operatorBearer, input, call) {
      if (
        !(call?.signal instanceof AbortSignal) ||
        !input?.target ||
        input.expectedDirectRoles !== undefined
      )
        throw new HeimdallError("invalid_argument");
      const signal = AbortSignal.any([call.signal, AbortSignal.timeout(30_000)]);
      const desired = { target: { ...input.target }, idempotencyKey: input.idempotencyKey };
      const operator = await auth.verifyMembershipOperator(operatorBearer, signal);
      return execute("import_owner", operator, desired, { signal });
    },
    grantOwner: (actor, input, call) => execute("grant_owner", actor, input, call),
    revokeOwner: (actor, input, call) => execute("revoke_owner", actor, input, call),
    removeOwner: (actor, input, call) => execute("remove_owner", actor, input, call),
    async authorizeInvitation(actor, input, call) {
      await mutate("add_member", actor, input, call, undefined, true);
    },
    async acceptInvitation(recipient, inviter, input, call) {
      if (!inviter) throw new HeimdallError("invalid_argument");
      return execute("add_member", recipient, input, call, inviter);
    },
    add: (actor, input, call) => execute("add_member", actor, input, call),
    assignRoles: (actor, input, call) => execute("assign_roles", actor, input, call),
    transferOwnership: (actor, input, call) => execute("transfer_owner", actor, input, call),
    remove: (actor, input, call) => execute("remove_member", actor, input, call),
  });
  return {
    memberships,
    async retire(actor, input, call) {
      if (!auth.owns(actor)) throw new HeimdallError("unauthenticated");
      const result = await execute(
        "retire_workspace",
        actor,
        {
          target: { issuer: actor.issuer, subject: actor.subject },
          idempotencyKey: input?.idempotencyKey,
        },
        call,
      );
      return { ...result, status: result.status === "confirmed" ? "retired" : "pending" };
    },
  };
}
