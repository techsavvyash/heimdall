import type { Principal } from "../runtime.js";
import { HeimdallError, checkCancellation } from "./errors.js";
import { decodeIdentity, encodeIdentity } from "./identity-encoding.js";
import { createRolePolicy } from "./rolepolicy/service.js";
import type {
  Adjustment,
  Audit,
  Authorization,
  CustomRole,
  Definition,
  Initialization,
  Migration,
  MigrationPreview,
  Ports,
  ReadResult,
  Receipt,
  Retirement,
  RoleUpdate,
  Scope,
} from "./rolepolicy/types.js";

type Call = { signal: AbortSignal };
type Identity = { issuer: string; subject: string };
type Assignment = Retirement & { target: Readonly<Identity> };
type Recovery = { operationId: string; proof: string };
type RolePolicyAuthorization = Readonly<{
  scope: Readonly<Scope>;
  action: Authorization["action"];
  role?: string;
  target?: Readonly<Identity>;
  permissions?: readonly string[];
}>;
type RolePolicyRecovery = Readonly<
  Recovery & {
    scope: Readonly<Scope>;
    binding: Readonly<Definition["binding"]>;
  }
>;

export type WorkspaceRolePolicyOptions = {
  previousDeployments?: readonly Readonly<{ configJSON: string; manifestJSON: string }>[];
  authorize(
    actor: Principal,
    request: RolePolicyAuthorization,
    signal: AbortSignal,
  ): Promise<boolean>;
  authorizeMaintenance(
    actor: Principal,
    request: RolePolicyAuthorization,
    signal: AbortSignal,
  ): Promise<boolean>;
  authorizeGrant(
    actor: Principal,
    scope: Readonly<Scope>,
    permission: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  verifyQuiescence(
    actor: Principal,
    request: RolePolicyRecovery,
    signal: AbortSignal,
  ): Promise<boolean>;
};

export type RolePolicy = Readonly<{
  read(actor: Principal, call: Call): Promise<ReadResult>;
  set(actor: Principal, input: Adjustment, call: Call): Promise<Receipt>;
  create(actor: Principal, input: CustomRole, call: Call): Promise<Receipt>;
  update(actor: Principal, input: RoleUpdate, call: Call): Promise<Receipt>;
  retire(actor: Principal, input: Retirement, call: Call): Promise<Receipt>;
  assign(actor: Principal, input: Assignment, call: Call): Promise<Receipt>;
  unassign(actor: Principal, input: Assignment, call: Call): Promise<Receipt>;
  initialize(actor: Principal, input: Initialization, call: Call): Promise<Receipt>;
  preview(actor: Principal, call: Call): Promise<MigrationPreview>;
  migrate(actor: Principal, input: Migration, call: Call): Promise<Receipt>;
  recover(actor: Principal, input: Recovery, call: Call): Promise<Receipt>;
}>;

type FacadePorts = Pick<Ports, "store" | "generation" | "hasRole" | "apply" | "matches"> & {
  options: WorkspaceRolePolicyOptions;
  verifyActor(
    scope: Scope,
    actor: Principal,
    action: Authorization["action"],
    signal: AbortSignal,
  ): Promise<string>;
  hasPermission(
    scope: Scope,
    actor: Principal,
    permission: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  audit(scope: Scope, actor: Principal, event: Audit, signal: AbortSignal): Promise<void>;
  verifyBinding?(binding: Definition["binding"], signal: AbortSignal): Promise<void>;
};
const maintenance = new Set<Authorization["action"]>([
  "initialize",
  "preview",
  "recover",
  "migrate",
]);

export function tenantRolePolicy(
  definition: Definition,
  scope: Scope,
  ports: FacadePorts,
): RolePolicy {
  const scoped = Object.freeze({ ...scope });
  if (
    !ports.options ||
    [
      ports.options.authorize,
      ports.options.authorizeMaintenance,
      ports.options.authorizeGrant,
      ports.options.verifyQuiescence,
      ports.verifyActor,
      ports.hasPermission,
      ports.audit,
    ].some((p) => typeof p !== "function")
  )
    throw new HeimdallError("invalid_argument");
  const bound = ports.options;
  type Engine = ReturnType<typeof createRolePolicy>;
  async function invoke<T>(
    actor: Principal,
    action: Authorization["action"],
    call: Call,
    run: (engine: Engine, user: string, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const signal = call?.signal;
    if (!(signal instanceof AbortSignal)) throw new HeimdallError("invalid_argument");
    checkCancellation(signal);
    if (!actor || typeof actor !== "object") throw new HeimdallError("unauthenticated");
    const user = await ports.verifyActor(scoped, actor, action, signal);
    const api = createRolePolicy(definition, {
      ...ports,
      authorize: (_scope, request, operation) => {
        const policy = maintenance.has(request.action)
          ? bound.authorizeMaintenance
          : bound.authorize;
        const body = {
          scope: scoped,
          action: request.action,
          ...(request.role === undefined ? {} : { role: request.role }),
          ...(request.target === undefined
            ? {}
            : { target: Object.freeze(decodeIdentity(request.target)) }),
          ...(request.permissions === undefined
            ? {}
            : { permissions: Object.freeze([...request.permissions]) }),
        };
        return policy.call(bound, actor, Object.freeze(body), operation);
      },
      canGrant: async (_scope, _user, permission, operation) =>
        (await bound.authorizeGrant(actor, scoped, permission, operation)) &&
        (await ports.hasPermission(scoped, actor, permission, operation)),
      audit: (_scope, event, operation) => ports.audit(scoped, actor, event, operation),
      verifyQuiescence: async (_scope, binding, operationId, proof, operation) => {
        const quiescent = await bound.verifyQuiescence(
          actor,
          Object.freeze({
            scope: scoped,
            binding: Object.freeze({ ...binding }),
            operationId,
            proof,
          }),
          operation,
        );
        if (quiescent) await ports.verifyBinding?.(binding, operation);
        return quiescent;
      },
    });
    return run(api, user, signal);
  }
  function assignment(input: Assignment) {
    if (!input?.target) throw new HeimdallError("invalid_argument");
    const { issuer, subject } = input.target;
    return { ...input, target: encodeIdentity(issuer, subject) };
  }
  const api: RolePolicy = {
    read: (actor, call) =>
      invoke(actor, "read", call, (engine, user, signal) => engine.read(scoped, user, signal)),
    set: (actor, input, call) =>
      invoke(actor, "set", call, (engine, user, signal) => engine.set(scoped, user, input, signal)),
    create: (actor, input, call) =>
      invoke(actor, "create", call, (engine, user, signal) =>
        engine.create(scoped, user, input, signal),
      ),
    update: (actor, input, call) =>
      invoke(actor, "update", call, (engine, user, signal) =>
        engine.update(scoped, user, input, signal),
      ),
    retire: (actor, input, call) =>
      invoke(actor, "retire", call, (engine, user, signal) =>
        engine.retire(scoped, user, input, signal),
      ),
    assign: (actor, input, call) =>
      invoke(actor, "assign", call, (engine, user, signal) =>
        engine.assign(scoped, user, assignment(input), signal),
      ),
    unassign: (actor, input, call) =>
      invoke(actor, "unassign", call, (engine, user, signal) =>
        engine.unassign(scoped, user, assignment(input), signal),
      ),
    initialize: (actor, input, call) =>
      invoke(actor, "initialize", call, (engine, user, signal) =>
        engine.initialize(scoped, user, input, signal),
      ),
    preview: (actor, call) =>
      invoke(actor, "preview", call, (engine, user, signal) =>
        engine.preview(scoped, user, signal),
      ),
    migrate: (actor, input, call) =>
      invoke(actor, "migrate", call, (engine, user, signal) =>
        engine.migrate(scoped, user, input, signal),
      ),
    recover: (actor, input, call) =>
      invoke(actor, "recover", call, (engine, user, signal) =>
        engine.recover(scoped, user, input.operationId, input.proof, signal),
      ),
  };
  return Object.freeze(api);
}
