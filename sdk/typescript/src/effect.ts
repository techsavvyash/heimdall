import type { GuardedOperation, GuardRequest, Operation } from "./guard.js";
import type { ResourceConditions } from "./internal/managed-resource-access.js";
import type { PermissionDecision } from "./internal/permission-snapshot.js";
import type { Agents } from "./internal/execution/administration.js";
import type { Handoffs } from "./internal/execution/handoff.js";
import type { Executions } from "./internal/execution/types.js";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { checkCancellation, HeimdallError } from "./internal/errors.js";
import {
  domainPromise,
  domainSync,
  operation,
  scopedOperation,
} from "./internal/effect-runtime.js";
import type {
  MemberPage,
  MemberQuery,
  MembershipDirectoryOptions,
} from "./internal/membership-directory.js";
import type {
  SessionControls,
  SessionCredential,
  SessionStatus,
  SignIn,
} from "./internal/identity-runtime/types.js";
import type { OAuthCredential } from "./internal/oauth-resource.js";
import { createPKCE as createPKCEPair, type PKCE } from "./internal/sign-in/pkce.js";
import type { WorkspaceOnboarding } from "./internal/managed-onboarding.js";
import type { ReconcileOptions, ReconcileResult } from "./internal/reconcile-operations.js";
import type { DiscoveryOptions, WorkspaceDiscovery } from "./internal/workspace-discovery.js";
import {
  initializeRuntime,
  type Heimdall as PromiseHeimdall,
  type Principal,
  type OAuthPrincipal,
  type DecisionActor,
  type Resource,
  type ResourceDiscovery,
  type ResourceDiscoveryOptions,
  type RuntimeOptions,
  type SessionOptions,
  type Tenant,
} from "./runtime.js";

export { HeimdallError };
export type {
  OAuthAuthorizationServer,
  OAuthContext,
  OAuthCredential,
  OAuthGrant,
  OAuthResourceClient,
  OAuthResourceOptions,
  OAuthSessionLink,
} from "./internal/oauth-resource.js";
export type {
  MemberPage,
  MemberQuery,
  MembershipDirectoryOptions,
  Principal,
  OAuthPrincipal,
  DecisionActor,
  GuardRequest,
  Operation,
  PKCE,
  ResourceConditions,
  RuntimeOptions,
  SessionOptions,
};

/** Creates a fresh S256 challenge and verifier each time the Effect runs. */
export function createPKCE(): Effect.Effect<PKCE, HeimdallError> {
  return domainSync(createPKCEPair);
}

type RequestOptions = { signal: AbortSignal };
type ScopedCall<Call> = Call extends (
  ...args: [...infer Args, RequestOptions]
) => Promise<infer Result>
  ? (...args: Args) => Effect.Effect<Result, HeimdallError>
  : never;
type DiscoveryList<Discovery extends ResourceDiscovery | WorkspaceDiscovery> = (
  actor: Principal,
  options?: Omit<Parameters<Discovery["list"]>[1], "signal">,
) => Effect.Effect<Awaited<ReturnType<Discovery["list"]>>, HeimdallError>;

export type EffectRolePolicy = ScopedMethods<NonNullable<Tenant["rolePolicy"]>>;
export type EffectMemberships = ScopedMethods<Omit<NonNullable<Tenant["memberships"]>, "list">> & {
  list(
    actor: Principal,
    query?: Omit<MemberQuery, "signal">,
  ): Effect.Effect<MemberPage, HeimdallError>;
};

export interface EffectWorkspaceDiscovery {
  list: DiscoveryList<WorkspaceDiscovery>;
}

export interface EffectResourceDiscovery {
  list: DiscoveryList<ResourceDiscovery>;
}

export interface EffectWorkspaceOnboarding {
  create: ScopedCall<WorkspaceOnboarding["create"]>;
  get: ScopedCall<WorkspaceOnboarding["get"]>;
  resume: ScopedCall<WorkspaceOnboarding["resume"]>;
  operationMetrics: ScopedCall<WorkspaceOnboarding["operationMetrics"]>;
  reconcile(
    options?: Omit<ReconcileOptions, "signal">,
  ): Effect.Effect<ReconcileResult, HeimdallError>;
}

interface EffectWorkspaceChecks {
  can(
    actor: DecisionActor | OAuthPrincipal,
    permission: string,
  ): Effect.Effect<boolean, HeimdallError>;
  require(
    actor: DecisionActor | OAuthPrincipal,
    permission: string,
  ): Effect.Effect<void, HeimdallError>;
}

export interface EffectResource extends ScopedMethods<
  Pick<Resource, "initialize" | "grant" | "revoke" | "retire">
> {
  can(
    actor: DecisionActor,
    permission: string,
    conditions?: ResourceConditions,
  ): Effect.Effect<boolean, HeimdallError>;
  require(
    actor: DecisionActor,
    permission: string,
    conditions?: ResourceConditions,
  ): Effect.Effect<void, HeimdallError>;
}

export type EffectGuardedOperation<Input, Result> = (
  actor: DecisionActor,
  input: Input,
  request?: GuardRequest,
) => Effect.Effect<Result, HeimdallError>;

export interface EffectTenant extends EffectWorkspaceChecks {
  guard<Input, Delivery, Result>(
    operation: Operation<Input, Delivery, Result>,
  ): EffectGuardedOperation<Input, Result>;
  recoverResource?: ScopedCall<NonNullable<Tenant["recoverResource"]>>;
  permissions(actor: DecisionActor): Effect.Effect<string[], HeimdallError>;
  checkPermissions(
    actor: DecisionActor,
    permissions: readonly string[],
  ): Effect.Effect<PermissionDecision[], HeimdallError>;
  roles(actor: Principal): Effect.Effect<string[], HeimdallError>;
  resource(type: string, id: string): EffectResource;
  createResourceDiscovery(
    type: string,
    permission: string,
    options: ResourceDiscoveryOptions,
  ): Effect.Effect<EffectResourceDiscovery, HeimdallError>;
  delegations?: ScopedMethods<Handoffs["delegations"]>;
  instructions?: ScopedMethods<Handoffs["instructions"]>;
  memberships?: EffectMemberships;
  rolePolicy?: EffectRolePolicy;
  retire?: ScopedCall<NonNullable<Tenant["retire"]>>;
  suspend?: ScopedCall<NonNullable<Tenant["suspend"]>>;
  resume?: ScopedCall<NonNullable<Tenant["resume"]>>;
}

export interface EffectSessions {
  start(request: Request): Effect.Effect<Response, HeimdallError>;
  startFederation(request: Request, tenantId: string): Effect.Effect<Response, HeimdallError>;
  callback(request: Request): Effect.Effect<Response, HeimdallError>;
  authenticate(request: Request): Effect.Effect<Principal, HeimdallError>;
  logout(request: Request): Effect.Effect<Response, HeimdallError>;
}

export type EffectSignIn = { [K in keyof SignIn]: ScopedCall<SignIn[K]> };
type RevokeSession = (
  actor: Principal,
  target: string,
  options: { idempotencyKey: string },
) => Effect.Effect<SessionStatus, HeimdallError>;
export interface EffectSessionControls {
  list(
    actor: Principal,
    subject: string,
    options?: Omit<Parameters<SessionControls["list"]>[2], "signal">,
  ): Effect.Effect<Awaited<ReturnType<SessionControls["list"]>>, HeimdallError>;
  revoke: RevokeSession;
  revokeAll: RevokeSession;
  revokeByClient: RevokeSession;
  retryProviderCleanup(
    actor: Principal,
    clientId: string,
  ): Effect.Effect<Awaited<ReturnType<SessionControls["retryProviderCleanup"]>>, HeimdallError>;
  refresh: ScopedCall<SessionControls["refresh"]>;
}
type ScopedMethods<Api> = { readonly [K in keyof Api]: ScopedCall<Api[K]> };
export interface EffectHeimdall {
  readonly oauth?: Readonly<{
    authenticate(credential: OAuthCredential): Effect.Effect<OAuthPrincipal, HeimdallError>;
  }>;
  agents?: ScopedMethods<Agents>;
  executions?: ScopedMethods<Executions>;
  signIn?: EffectSignIn;
  authenticate?(
    credential: SessionCredential,
    options?: { activity?: boolean },
  ): Effect.Effect<Principal, HeimdallError>;
  sessions?: EffectSessionControls;
  readonly tokens: Readonly<{
    verify(accessToken: string): Effect.Effect<Principal, HeimdallError>;
  }>;
  tenant(id: string): Effect.Effect<EffectTenant, HeimdallError>;
  createSessions(options: SessionOptions): Effect.Effect<EffectSessions, HeimdallError>;
  createWorkspaceDiscovery(
    options: DiscoveryOptions,
  ): Effect.Effect<EffectWorkspaceDiscovery, HeimdallError>;
  verifyEnterpriseProviderTest: ScopedCall<PromiseHeimdall["verifyEnterpriseProviderTest"]>;
  onboarding?: EffectWorkspaceOnboarding;
  reconcile?: EffectWorkspaceOnboarding["reconcile"];
  operationMetrics?: EffectWorkspaceOnboarding["operationMetrics"];
  exportManagedPage?: ScopedCall<NonNullable<PromiseHeimdall["exportManagedPage"]>>;
  exportManagedInventory?: ScopedCall<NonNullable<PromiseHeimdall["exportManagedInventory"]>>;
}

// Product connector failures pass through the Promise guard without translation.
function guardFailure(error: unknown): Effect.Effect<never, HeimdallError> {
  return error instanceof HeimdallError ? Effect.fail(error) : Effect.die(error);
}

export class Heimdall extends Context.Service<Heimdall, EffectHeimdall>()(
  "@techsavvyash/heimdall-sdk/effect/Heimdall",
) {
  static layer(configJSON: string, manifestJSON: string, options: RuntimeOptions) {
    return Layer.effect(Heimdall, makeHeimdall(configJSON, manifestJSON, options));
  }
}

/** Initialize on execution. The scope owns the client and its work; product ports remain borrowed. */
export function makeHeimdall(
  configJSON: string,
  manifestJSON: string,
  options: RuntimeOptions,
): Effect.Effect<EffectHeimdall, HeimdallError, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const lifetime = yield* Effect.abortSignal;
    const runtime = yield* operation(
      (signal) => initializeRuntime(configJSON, manifestJSON, options, signal, lifetime),
      lifetime,
    );
    const run = <A>(
      make: (signal: AbortSignal) => Effect.Effect<A, HeimdallError>,
      caller?: AbortSignal,
    ) => scopedOperation(operation(make, lifetime, caller), scope, lifetime);
    const lift =
      <Args extends unknown[], A>(
        perform: (...args: [...Args, RequestOptions]) => Promise<A>,
        recoveryId?: (value: A) => string | undefined,
      ) =>
      (...args: Args) =>
        run((signal) =>
          domainPromise(async () => {
            const result = await perform(...args, { signal });
            const uncertain = signal.aborted ? recoveryId?.(result) : undefined;
            if (uncertain !== undefined) throw new HeimdallError("outcome_unknown", uncertain);
            return result;
          }),
        );
    const recoveryId = (value: { operationId: string; reason?: string }) =>
      value.reason === "recovery_required" ? value.operationId : undefined;
    const discovery = <Result>(
      list: (
        actor: Principal,
        call: { signal: AbortSignal; cursor?: string; limit?: number },
      ) => Promise<Result>,
    ) =>
      Object.freeze({
        list: (actor: Principal, options?: { cursor?: string; limit?: number }) =>
          run((signal) => domainPromise(() => list(actor, { ...options, signal }))),
      });
    const route =
      <Args extends unknown[], A>(
        perform: (request: Request, ...args: [...Args, AbortSignal]) => Promise<A>,
      ) =>
      (request: Request, ...args: Args) =>
        Effect.suspend(() =>
          run((signal) => domainPromise(() => perform(request, ...args, signal)), request.signal),
        );
    type RuntimeTenant = ReturnType<typeof runtime.tenant>;
    const workspaceAccess = (tenant: RuntimeTenant): EffectWorkspaceChecks =>
      Object.freeze({
        can: (actor: DecisionActor | OAuthPrincipal, permission: string) =>
          run((signal) => tenant.can(actor, permission, signal)),
        require: (actor: DecisionActor | OAuthPrincipal, permission: string) =>
          run((signal) => tenant.require(actor, permission, signal)),
      });
    const resourceAccess = (tenant: RuntimeTenant, type: string, id: string): EffectResource => {
      const resource = tenant.resource(type, id);
      const { initialize, grant, revoke, retire } = tenant.promise.resource(type, id);
      return Object.freeze({
        can: (actor: DecisionActor, permission: string, conditions?: ResourceConditions) =>
          run((signal) => resource.can(actor, permission, signal, conditions)),
        require: (actor: DecisionActor, permission: string, conditions?: ResourceConditions) =>
          run((signal) => resource.require(actor, permission, signal, conditions)),
        ...(initialize ? { initialize: lift(initialize) } : {}),
        ...(grant ? { grant: lift(grant) } : {}),
        ...(revoke ? { revoke: lift(revoke) } : {}),
        ...(retire ? { retire: lift(retire) } : {}),
      });
    };
    const guard =
      (register: Tenant["guard"]) =>
      <Input, Delivery, Result>(
        definition: Operation<Input, Delivery, Result>,
      ): EffectGuardedOperation<Input, Result> => {
        let invoke: GuardedOperation<Input, Result>;
        try {
          invoke = register(definition);
        } catch (error) {
          return () => guardFailure(error);
        }
        return (actor, input, request) =>
          Effect.suspend(() => {
            if (
              request !== undefined &&
              (!request ||
                typeof request !== "object" ||
                (request.signal !== undefined && !(request.signal instanceof AbortSignal)))
            )
              return Effect.fail(new HeimdallError("invalid_argument"));
            return run(
              (signal) =>
                Effect.tryPromise({
                  try: () => invoke(actor, input, { ...request, signal }),
                  catch: (error) => error,
                }).pipe(Effect.catch(guardFailure)),
              request?.signal,
            );
          });
      };
    const {
      onboarding: managedOnboarding,
      exportManagedPage,
      exportManagedInventory,
    } = runtime.promise;
    const onboarding: EffectWorkspaceOnboarding | undefined =
      managedOnboarding &&
      Object.freeze({
        create: lift(managedOnboarding.create, recoveryId),
        get: lift(managedOnboarding.get),
        resume: lift(managedOnboarding.resume, recoveryId),
        operationMetrics: lift(managedOnboarding.operationMetrics),
        reconcile: (options?: Omit<ReconcileOptions, "signal">) =>
          run((signal) => domainPromise(() => managedOnboarding.reconcile({ ...options, signal }))),
      });
    const { agents, executions } = runtime.promise;
    const bound = runtime.bound;
    const oauth = runtime.oauth;
    const revoke =
      (action: "revoke" | "revokeByClient" | "revokeAll"): RevokeSession =>
      (actor, target, options) =>
        run((signal) =>
          domainPromise(() => bound!.sessions[action](actor, target, { ...options, signal })),
        );
    const sessions: EffectSessionControls | undefined =
      bound &&
      Object.freeze<EffectSessionControls>({
        list: (actor, subject, options) =>
          run((signal) =>
            domainPromise(() => bound.sessions.list(actor, subject, { ...options, signal })),
          ),
        revoke: revoke("revoke"),
        revokeAll: revoke("revokeAll"),
        revokeByClient: revoke("revokeByClient"),
        retryProviderCleanup: (actor, clientId) =>
          run((signal) =>
            domainPromise(() => bound.sessions.retryProviderCleanup(actor, clientId, { signal })),
          ),
        refresh: lift(bound.sessions.refresh),
      });
    return Object.freeze({
      ...(agents
        ? {
            agents: Object.freeze({
              begin: lift(agents.begin),
              issue: lift(agents.issue),
              register: lift(agents.register),
              addCredential: lift(agents.addCredential),
              rotateCredential: lift(agents.rotateCredential),
              revokeCredential: lift(agents.revokeCredential),
              disable: lift(agents.disable),
              status: lift(agents.status),
              retryCleanup: lift(agents.retryCleanup),
            }),
          }
        : {}),
      ...(executions
        ? {
            executions: Object.freeze({
              bind: lift(executions.bind),
              authenticate: lift(executions.authenticate),
            }),
          }
        : {}),
      ...(oauth
        ? {
            oauth: Object.freeze({
              authenticate: (credential: OAuthCredential) =>
                run((signal) => oauth(credential, signal)),
            }),
          }
        : {}),
      ...(bound && sessions
        ? {
            sessions,
            signIn: Object.freeze({
              begin: lift(bound.signIn.begin),
              advance: lift(bound.signIn.advance),
            }),
            authenticate: (credential: SessionCredential, options?: { activity?: boolean }) =>
              run((signal) =>
                domainPromise(() => bound.authenticate(credential, { ...options, signal })),
              ),
          }
        : {}),
      ...(onboarding
        ? {
            onboarding,
            reconcile: onboarding.reconcile,
            operationMetrics: onboarding.operationMetrics,
          }
        : {}),
      ...(exportManagedPage && exportManagedInventory
        ? {
            exportManagedPage: lift(exportManagedPage),
            exportManagedInventory: lift(exportManagedInventory),
          }
        : {}),
      verifyEnterpriseProviderTest: lift(runtime.promise.verifyEnterpriseProviderTest),
      createWorkspaceDiscovery: (options: DiscoveryOptions) =>
        domainSync(() => {
          checkCancellation(lifetime);
          return discovery(runtime.promise.createWorkspaceDiscovery(options).list);
        }),
      tokens: Object.freeze({
        verify: (token: string) => run((signal) => runtime.verify(token, signal)),
      }),
      tenant: (id: string) =>
        domainSync(() => {
          checkCancellation(lifetime);
          const tenant = runtime.tenant(id);
          const {
            memberships,
            retire,
            suspend,
            resume,
            delegations,
            instructions,
            rolePolicy,
            recoverResource,
          } = tenant.promise;
          return Object.freeze({
            ...(delegations
              ? {
                  delegations: Object.freeze({
                    create: lift(delegations.create),
                    restrict: lift(delegations.restrict),
                    revoke: lift(delegations.revoke),
                  }),
                }
              : {}),
            ...(instructions
              ? { instructions: Object.freeze({ authorize: lift(instructions.authorize) }) }
              : {}),
            ...(rolePolicy
              ? {
                  rolePolicy: Object.freeze({
                    read: lift(rolePolicy.read),
                    set: lift(rolePolicy.set),
                    create: lift(rolePolicy.create),
                    update: lift(rolePolicy.update),
                    retire: lift(rolePolicy.retire),
                    assign: lift(rolePolicy.assign),
                    unassign: lift(rolePolicy.unassign),
                    initialize: lift(rolePolicy.initialize),
                    preview: lift(rolePolicy.preview),
                    migrate: lift(rolePolicy.migrate),
                    recover: lift(rolePolicy.recover),
                  }),
                }
              : {}),
            ...(memberships && retire && suspend && resume
              ? {
                  retire: lift(retire, recoveryId),
                  suspend: lift(suspend),
                  resume: lift(resume),
                  memberships: Object.freeze({
                    list: (actor: Principal, query?: Omit<MemberQuery, "signal">) =>
                      run((signal) =>
                        domainPromise(() => memberships.list(actor, { ...query, signal })),
                      ),
                    add: lift(memberships.add, recoveryId),
                    assignRoles: lift(memberships.assignRoles, recoveryId),
                    ...(memberships.assignWorkspaceRole
                      ? { assignWorkspaceRole: lift(memberships.assignWorkspaceRole) }
                      : {}),
                    ...(memberships.unassignWorkspaceRole
                      ? { unassignWorkspaceRole: lift(memberships.unassignWorkspaceRole) }
                      : {}),
                    remove: lift(memberships.remove, recoveryId),
                    transferOwnership: lift(memberships.transferOwnership, recoveryId),
                    grantOwner: lift(memberships.grantOwner, recoveryId),
                    revokeOwner: lift(memberships.revokeOwner, recoveryId),
                    removeOwner: lift(memberships.removeOwner, recoveryId),
                    importMember: lift(memberships.importMember, recoveryId),
                    importOwner: lift(memberships.importOwner, recoveryId),
                    authorizeInvitation: lift(memberships.authorizeInvitation),
                    acceptInvitation: lift(memberships.acceptInvitation, recoveryId),
                  }),
                }
              : {}),
            ...workspaceAccess(tenant),
            guard: guard(tenant.promise.guard),
            ...(recoverResource ? { recoverResource: lift(recoverResource) } : {}),
            permissions: (actor: DecisionActor) =>
              run((signal) => tenant.permissions(actor, signal)),
            checkPermissions: (actor: DecisionActor, actions: readonly string[]) =>
              run((signal) => tenant.checkPermissions(actor, actions, signal)),
            roles: (actor: Principal) => run((signal) => tenant.roles(actor, signal)),
            resource: (type: string, resourceId: string) =>
              resourceAccess(tenant, type, resourceId),
            createResourceDiscovery: (
              type: string,
              permission: string,
              options: ResourceDiscoveryOptions,
            ) =>
              domainSync(() => {
                checkCancellation(lifetime);
                return discovery(
                  tenant.promise.createResourceDiscovery(type, permission, options).list,
                );
              }),
          });
        }),
      createSessions: (options: SessionOptions) =>
        run((signal) => runtime.createSessions(options, signal)).pipe(
          Effect.map((sessions) =>
            Object.freeze({
              authenticate: (request: Request) =>
                Effect.suspend(() =>
                  run((signal) => sessions.authenticate(request, signal), request.signal),
                ),
              start: route(sessions.routes.start),
              startFederation: route(sessions.routes.startFederation),
              callback: route(sessions.routes.callback),
              logout: route(sessions.routes.logout),
            }),
          ),
        ),
    });
  });
}
