import {
  createAuthority,
  captureAuthority,
  type AuthorityOptions,
} from "./internal/execution/authority.js";
import type { Agents } from "./internal/execution/administration.js";
import type { Handoffs } from "./internal/execution/handoff.js";
import type { Executions } from "./internal/execution/types.js";
import type { Mode } from "./internal/execution/client-policy.js";
import type { Person } from "./internal/execution/proof.js";
import {
  ClientRegistry,
  type ClientPolicy,
  type Catalog,
} from "./internal/execution/client-policy.js";
import {
  captureOAuth,
  type OAuthResourceOptions,
  type OAuthCredential,
  type OAuthContext,
} from "./internal/oauth-resource.js";
import { captureIdentity, createBoundIdentity } from "./internal/identity-runtime/index.js";
import type { BoundIdentity, IdentityOptions } from "./internal/identity-runtime/types.js";
import type { BoundSessionStore } from "./internal/postgres/bound-storage.js";
import type { ManagedExport } from "./internal/postgres/export.js";
import type {
  MaintenanceContext,
  TenantSSOPolicySource,
} from "./internal/audited-authentication.js";
import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import {
  managedMemberships,
  type Memberships,
  type MembershipImportPolicy,
  type WorkspaceRetirementInput,
  type WorkspaceRetirementPolicy,
  type WorkspaceRetirementStatus,
} from "./internal/managed-memberships.js";
import {
  createMembershipDirectory,
  type MembershipDirectoryOptions,
  type MemberQuery,
} from "./internal/membership-directory.js";
import type { ManagedWorkspace, WorkspaceRecords } from "./internal/postgres/workspaces.js";
import { managedOnboarding } from "./internal/managed-onboarding.js";
import type {
  WorkspaceCreationPolicy,
  WorkspaceOnboarding,
} from "./internal/managed-onboarding.js";
import type { OperationRecords } from "./internal/postgres/operations.js";
import { workspaceDiscovery } from "./internal/workspace-discovery.js";
import type {
  DiscoveryOptions,
  WorkspaceDiscovery,
  WorkspaceSource,
} from "./internal/workspace-discovery.js";
import { encodeIdentity } from "./internal/identity-encoding.js";
import { browserSession } from "./internal/browser-session.js";
import { createBrowserLoginHTTP } from "./internal/browser-login-http.js";
import { BrowserLoginRecords } from "./internal/postgres/login.js";
import { customSessionStore } from "./internal/custom-session-store.js";
import type { SessionStoreOptions } from "./internal/custom-session-store.js";
import { parseIdentityContext } from "./internal/identity-context.js";
import { parseDeployment } from "./internal/configuration.js";
import { discoverOIDC } from "./internal/oidc-discovery.js";
import type { PermissionDecision, SnapshotSource } from "./internal/permission-snapshot.js";
import type { RolePolicy, WorkspaceRolePolicyOptions } from "./internal/role-policy.js";
import { capturePreviousRolePolicyModels } from "./internal/role-policy-models.js";
import { createRolePolicyRuntime } from "./internal/role-policy-runtime.js";
import { policyAdministration } from "./internal/policy-administration.js";
import { tenantGuard } from "./internal/tenant-guard.js";
import {
  captureResourceAccess,
  createResourceAccess,
  type ResourceConditions,
  type ResourceConditionsSource,
} from "./internal/managed-resource-access.js";
import type {
  createResourceAdministration,
  ResourceManagementOptions,
  ResourceRecoveryInput,
  ResourceMutationStatus,
} from "./resource-administration.js";
import type { ResourcePolicyOptions } from "./internal/resource-policy.js";
import { PinnedModel } from "./internal/model-binding.js";
import { AuditedAuthentication } from "./internal/audited-authentication.js";
import { bounded, type AuditAppendBatch } from "./internal/audited-decision.js";
import { domainPromise, domainSync, providerPromise } from "./internal/effect-runtime.js";
import { HeimdallError, checkCancellation } from "./internal/errors.js";
import type { TenantSSOPolicy } from "./internal/enterprise-evidence.js";

type AuthenticationArguments = ConstructorParameters<typeof AuditedAuthentication>;
export type IdentityGate = AuthenticationArguments[2];
export type AuditAppend = AuthenticationArguments[3];
export type AuditReceipt = Awaited<ReturnType<AuditAppend>>;
export type RuntimeStorage = {
  boundSessions?: BoundSessionStore;
  productId: string;
  environment: string;
  /** Read-only readiness: validate durable stores and their configured scope. Never migrate here. */
  ready(signal: AbortSignal): Promise<void>;
  identity: IdentityGate;
  appendAudit: AuditAppend;
  /** Atomically retain up to 256 same-phase snapshot children and return receipts in input order. */
  appendAuditBatch?: AuditAppendBatch;
  managed?: {
    allows(id: string, signal: AbortSignal): Promise<boolean>;
    source(actor: Principal): WorkspaceSource;
    workspace?: WorkspaceRecords["get"];
    exportReader?: Pick<ManagedExport, "scan" | "withSnapshot">;
    operations?: (binding: {
      productId: string;
      environment: string;
      modelId: string;
      storeId: string;
      modelHash: string;
      manifestVersion: number;
    }) => OperationRecords;
  };
  browser?: {
    login: Parameters<typeof createBrowserLoginHTTP>[1];
    sessions: Parameters<typeof browserSession>[2];
  };
};
export type RuntimeOptions = {
  /** Opt-in access-token verification for one protected resource. */
  oauth?: OAuthResourceOptions;
  rolePolicy?: WorkspaceRolePolicyOptions;
  /** Maximum number of tuples per OpenFGA batch request. Defaults to 50. */
  permissionBatchSize?: number;
  /** Direct human clients with bound identity. Use authority.clients when enabling tasks. */
  clientPolicies?: readonly ClientPolicy[];
  authority?: AuthorityOptions;
  identity?: IdentityOptions;
  policyVersion: string;
  tenantSSOPolicy?: TenantSSOPolicySource;
  resourceAccess?: ResourceAccess;
  resourceManagement?: ResourceManagementOptions;
  resourcePolicies?: ResourcePolicyOptions;
  authorizeWorkspaceCreation?: WorkspaceCreationPolicy;
  authorizeMembershipImport?: MembershipImportPolicy;
  membershipDirectory?: MembershipDirectoryOptions;
  authorizeOwnerImport?: MembershipImportPolicy;
  authorizeWorkspaceLifecycle?: WorkspaceLifecyclePolicy;
  authorizeWorkspaceRetirement?: WorkspaceRetirementPolicy;
  authorizeManagedExport?: ManagedExportPolicy;
  identityFreshnessMs?: number;
  credentials: {
    clientSecret(signal: AbortSignal): Promise<string>;
    openfgaKey(signal: AbortSignal): Promise<string>;
  };
  storage: RuntimeStorage;
  sessionStorage?: SessionStoreOptions;
};
declare const principalBrand: unique symbol;
export type Principal = Awaited<ReturnType<AuditedAuthentication["verify"]>> & {
  readonly [principalBrand]: true;
};
export type ExecutionPrincipal = Readonly<
  Omit<Principal, "kind" | "clientId"> & {
    kind: "human" | "agent";
    clientId: string;
    execution: Readonly<{
      workspaceId: string;
      mode: Mode;
      authority: Person;
      initiator?: Person;
    }>;
  }
>;
export type DecisionActor = Principal | ExecutionPrincipal;
/** A restricted actor accepted only by this runtime's direct workspace checks. */
export type OAuthPrincipal = Omit<Principal, typeof principalBrand> &
  Readonly<{
    [principalBrand]: "oauth";
    clientId: string;
    oauth: OAuthContext;
  }>;
export type OAuthResource = Readonly<{
  authenticate(
    credential: OAuthCredential,
    options: { signal: AbortSignal },
  ): Promise<OAuthPrincipal>;
}>;
export type SessionOptions = Parameters<typeof browserSession>[3] & {
  callbackUrl: string;
  zitadelAPIAudience: string;
};
export type Sessions = Readonly<{
  start(request: Request): Promise<Response>;
  startFederation(request: Request, tenantId: string): Promise<Response>;
  callback(request: Request): Promise<Response>;
  authenticate(request: Request): Promise<Principal>;
  logout(request: Request): Promise<Response>;
}>;
export type WorkspaceLifecyclePolicy = (
  actor: Principal,
  workspaceId: string,
  action: "suspend" | "resume",
  signal: AbortSignal,
) => Promise<boolean>;
type LifecycleChange = (actor: Principal, options: { signal: AbortSignal }) => Promise<void>;
export type ResourceRef = Readonly<{ workspaceId: string; type: string; id: string }>;
/** A trusted, read-only check of the authoritative binding and active lifecycle. */
export type ResourceAccess = (resource: ResourceRef, signal: AbortSignal) => Promise<boolean>;
type ResourceCall = ResourceConditions & { signal: AbortSignal };
export type Resource = Partial<
  ReturnType<ReturnType<typeof createResourceAdministration>["forResource"]>
> &
  Readonly<{
    can(actor: DecisionActor, permission: string, options: ResourceCall): Promise<boolean>;
    require(actor: DecisionActor, permission: string, options: ResourceCall): Promise<void>;
  }>;
export type ResourceSummary = { id: string; name: string };
export type ResourceSource = {
  scan(
    input: { after: string | null; limit: number },
    options: { signal: AbortSignal },
  ): Promise<{
    items: { resource: ResourceSummary; position: string }[];
    exhausted: boolean;
  }>;
};
export type ResourceDiscoveryOptions = Omit<DiscoveryOptions, "source"> & {
  source: ResourceSource;
  /** Bind to the product's stable candidate source and filter revision. */
  queryKey: string;
  /** Load trusted facts for this exact current incarnation in a managed resource check. */
  conditions?(
    record: ResourceRef & Readonly<{ incarnation: string }>,
    actor: Principal,
    signal: AbortSignal,
  ): Promise<ResourceConditions>;
};
export type ResourceDiscovery = {
  list(
    actor: Principal,
    options: Parameters<WorkspaceDiscovery["list"]>[1],
  ): Promise<{
    items: ResourceSummary[];
    nextCursor: string | null;
  }>;
};

export type Tenant = Partial<Handoffs> &
  Readonly<{
    guard: ReturnType<typeof tenantGuard>;
    recoverResource?(
      actor: Principal,
      input: ResourceRecoveryInput,
      call: { signal: AbortSignal },
    ): Promise<ResourceMutationStatus>;
    resource(type: string, id: string): Resource;
    createResourceDiscovery(
      type: string,
      permission: string,
      options: ResourceDiscoveryOptions,
    ): ResourceDiscovery;
    rolePolicy?: RolePolicy;
    memberships?: Memberships & {
      assignWorkspaceRole?: RolePolicy["assign"];
      unassignWorkspaceRole?: RolePolicy["unassign"];
    };
    retire?(
      actor: Principal,
      input: WorkspaceRetirementInput,
      call: { signal: AbortSignal },
    ): Promise<WorkspaceRetirementStatus>;
    suspend?: LifecycleChange;
    resume?: LifecycleChange;
    permissions(actor: DecisionActor, options: { signal: AbortSignal }): Promise<string[]>;
    checkPermissions(
      actor: DecisionActor,
      permissions: readonly string[],
      options: { signal: AbortSignal },
    ): Promise<PermissionDecision[]>;
    roles(actor: Principal, options: { signal: AbortSignal }): Promise<string[]>;
    can(
      actor: DecisionActor | OAuthPrincipal,
      permission: string,
      options: { signal: AbortSignal },
    ): Promise<boolean>;
    require(
      actor: DecisionActor | OAuthPrincipal,
      permission: string,
      options: { signal: AbortSignal },
    ): Promise<void>;
  }>;
export type ManagedExportPolicy = (
  scope: MaintenanceContext,
  signal: AbortSignal,
) => Promise<boolean>;
export type ManagedExportRequest = Parameters<AuditedAuthentication["runManagedExport"]>[1];
type ExportCall = (
  token: string,
  request: ManagedExportRequest,
  options: { signal: AbortSignal },
) => Promise<string>;

export type Heimdall = Partial<BoundIdentity> &
  Readonly<{
    oauth?: OAuthResource;
    agents?: Agents;
    executions?: Executions;
    tenant(id: string): Tenant;
    onboarding?: WorkspaceOnboarding;
    reconcile?: WorkspaceOnboarding["reconcile"];
    operationMetrics?: WorkspaceOnboarding["operationMetrics"];
    exportManagedPage?: ExportCall;
    exportManagedInventory?: ExportCall;
    createWorkspaceDiscovery(options: DiscoveryOptions): WorkspaceDiscovery;
    createSessions(options: SessionOptions, request: { signal: AbortSignal }): Promise<Sessions>;
    verifyEnterpriseProviderTest(
      actor: Principal,
      verificationWorkspaceId: string,
      candidate: TenantSSOPolicy,
      request: { signal: AbortSignal },
    ): Promise<void>;
    tokens: Readonly<{
      verify(accessToken: string, options: { signal: AbortSignal }): Promise<Principal>;
    }>;
  }>;

/** Construct a scoped core runtime. Storage ports are trusted durable product integrations. */
export function createHeimdall(
  configJSON: string,
  manifestJSON: string,
  options: RuntimeOptions & { identity: IdentityOptions; authority: AuthorityOptions },
  request: { signal: AbortSignal },
): Promise<Heimdall & BoundIdentity & { readonly executions: Executions }>;
export function createHeimdall(
  configJSON: string,
  manifestJSON: string,
  options: RuntimeOptions & { identity: IdentityOptions },
  request: { signal: AbortSignal },
): Promise<Heimdall & BoundIdentity>;
export function createHeimdall(
  configJSON: string,
  manifestJSON: string,
  options: RuntimeOptions,
  request: { signal: AbortSignal },
): Promise<Heimdall>;
export async function createHeimdall(
  configJSON: string,
  manifestJSON: string,
  options: RuntimeOptions,
  request: { signal: AbortSignal },
): Promise<Heimdall> {
  return runRequest(request, (signal) =>
    initializeRuntime(configJSON, manifestJSON, options, signal).pipe(
      Effect.map((runtime) => runtime.promise),
    ),
  );
}

function runRequest<A>(
  request: { signal: AbortSignal },
  make: (signal: AbortSignal) => Effect.Effect<A, HeimdallError>,
): Promise<A> {
  if (!(request?.signal instanceof AbortSignal))
    return Promise.reject(new HeimdallError("invalid_argument"));
  return Effect.runPromise(make(request.signal));
}

function requireAllowed(decision: Effect.Effect<boolean, HeimdallError>) {
  return Effect.flatMap(decision, (allowed) =>
    allowed ? Effect.void : Effect.fail(new HeimdallError("forbidden")),
  );
}

function configureRuntime(
  configJSON: string,
  manifestJSON: string,
  options: RuntimeOptions,
  signal: AbortSignal,
) {
  checkCancellation(signal);
  const deployment = parseDeployment(configJSON, manifestJSON);
  const { config, manifest, artifact } = deployment;
  const storage = options?.storage;
  if (
    !options ||
    (options.permissionBatchSize !== undefined &&
      (!Number.isSafeInteger(options.permissionBatchSize) ||
        options.permissionBatchSize < 1 ||
        options.permissionBatchSize > 50)) ||
    typeof options.policyVersion !== "string" ||
    (options.resourceAccess !== undefined && typeof options.resourceAccess !== "function") ||
    !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(options.policyVersion) ||
    (options.identityFreshnessMs !== undefined &&
      (!Number.isSafeInteger(options.identityFreshnessMs) ||
        options.identityFreshnessMs < 0 ||
        options.identityFreshnessMs > 60000)) ||
    // A bound store must never construct a legacy reader.
    (storage?.boundSessions !== undefined) !== (options.identity !== undefined) ||
    (options.identity !== undefined &&
      (!storage?.boundSessions || !!storage.browser || !!options.sessionStorage)) ||
    storage?.productId !== config.productId ||
    storage?.environment !== config.environment ||
    typeof storage?.ready !== "function" ||
    typeof storage?.appendAudit !== "function" ||
    (storage.appendAuditBatch !== undefined && typeof storage.appendAuditBatch !== "function") ||
    typeof storage?.identity?.check !== "function" ||
    typeof storage?.identity?.invalidate !== "function" ||
    typeof options.credentials?.clientSecret !== "function" ||
    typeof options.credentials?.openfgaKey !== "function"
  )
    throw new HeimdallError("invalid_argument");
  // Capture all ports before the first await; caller mutation cannot redirect this runtime.
  const resourceAccess = options.resourceAccess;
  const ready = storage.ready.bind(storage);
  const append = storage.appendAudit.bind(storage);
  const appendBatch = storage.appendAuditBatch?.bind(storage);
  if (storage.browser && options.sessionStorage) throw new HeimdallError("invalid_argument");
  const custom =
    options.sessionStorage &&
    customSessionStore(config.productId, config.environment, options.sessionStorage);
  const invalidate = storage.identity.invalidate.bind(storage.identity);
  const gate: IdentityGate = {
    check: storage.identity.check.bind(storage.identity),
    invalidate: async (negative, signal) => {
      const session = custom && parseIdentityContext(negative.context);
      if (session && negative.reason === "token_inactive") {
        await custom.invalidateSessionVersion(session.key, session.revision, negative, signal);
      }
      await invalidate(session ? { ...negative, context: "bearer" } : negative, signal);
    },
  };
  const managed = storage.managed && {
    allows: storage.managed.allows.bind(storage.managed),
    source: storage.managed.source.bind(storage.managed),
  };
  const workspace = storage.managed?.workspace?.bind(storage.managed);
  const browser = custom
    ? { login: new BrowserLoginRecords(custom), sessions: custom }
    : storage.browser && {
        login: {
          start: storage.browser.login.start.bind(storage.browser.login),
          claim: storage.browser.login.claim.bind(storage.browser.login),
          ...(storage.browser.login.startFederation && storage.browser.login.claimFederation
            ? {
                startFederation: storage.browser.login.startFederation.bind(storage.browser.login),
                claimFederation: storage.browser.login.claimFederation.bind(storage.browser.login),
              }
            : {}),
        },
        sessions: {
          createSession: storage.browser.sessions.createSession.bind(storage.browser.sessions),
          getSession: storage.browser.sessions.getSession.bind(storage.browser.sessions),
          compareAndSwapSession: storage.browser.sessions.compareAndSwapSession.bind(
            storage.browser.sessions,
          ),
          deleteSession: storage.browser.sessions.deleteSession.bind(storage.browser.sessions),
          ...(storage.browser.sessions.replaceSession
            ? {
                replaceSession: storage.browser.sessions.replaceSession.bind(
                  storage.browser.sessions,
                ),
              }
            : {}),
        },
      };
  const secret = options.credentials.clientSecret.bind(options.credentials);
  const key = options.credentials.openfgaKey.bind(options.credentials);
  const policyVersion = options.policyVersion;
  const tenantSSOPolicy = options.tenantSSOPolicy;
  if (tenantSSOPolicy !== undefined && typeof tenantSSOPolicy !== "function")
    throw new HeimdallError("invalid_argument");
  const authorize = options.authorizeWorkspaceCreation;
  const authorizeLifecycle = options.authorizeWorkspaceLifecycle;
  const authorizeRetirement = options.authorizeWorkspaceRetirement;
  if (authorizeRetirement !== undefined && typeof authorizeRetirement !== "function")
    throw new HeimdallError("invalid_argument");
  const authorizeImport = options.authorizeMembershipImport;
  const authorizeOwnerImport = options.authorizeOwnerImport;
  if (
    [authorizeImport, authorizeOwnerImport].some(
      (policy) => policy !== undefined && typeof policy !== "function",
    )
  )
    throw new HeimdallError("invalid_argument");
  const operations = storage.managed?.operations?.({
    productId: config.productId,
    environment: config.environment,
    storeId: config.openfga.storeId,
    modelId: config.openfga.modelId,
    modelHash: artifact.modelHash,
    manifestVersion: config.manifestVersion,
  });
  if (authorize !== undefined && (!operations || typeof authorize !== "function"))
    throw new HeimdallError("invalid_argument");
  if (
    authorizeLifecycle !== undefined &&
    (!operations || !workspace || typeof authorizeLifecycle !== "function")
  )
    throw new HeimdallError("invalid_argument");
  const authorizeExport = options.authorizeManagedExport;
  const exportReader = storage.managed?.exportReader;
  if (
    authorizeExport !== undefined &&
    (typeof authorizeExport !== "function" ||
      typeof exportReader?.scan !== "function" ||
      typeof exportReader?.withSnapshot !== "function")
  )
    throw new HeimdallError("invalid_argument");
  const scanExport = exportReader?.scan.bind(exportReader);
  const snapshotExport = exportReader?.withSnapshot.bind(exportReader);
  const identity = options.identity !== undefined ? captureIdentity(options.identity) : undefined;
  const boundSessions = storage.boundSessions;
  if (options.authority !== undefined && (!managed || !operations || !boundSessions))
    throw new HeimdallError("invalid_argument");
  const known: Catalog = (permission, type) =>
    type === undefined
      ? Object.hasOwn(artifact.permissions, permission)
      : !!artifact.resources &&
        Object.hasOwn(artifact.resources, type) &&
        Object.hasOwn(artifact.resources[type]!.permissions, permission);
  let humanClients: ClientRegistry | undefined;
  if (options.clientPolicies !== undefined) {
    if (options.authority !== undefined || !identity) throw new HeimdallError("invalid_argument");
    const clients = new ClientRegistry(options.clientPolicies, known);
    if (
      identity.clients.length !== clients.clientsFor("human").length ||
      identity.clients.some(({ clientId }) => !clients.accepts(clientId, "human", "independent")) ||
      options.clientPolicies.some(
        (c) =>
          c.principals.length !== 1 ||
          c.modes.length !== 1 ||
          c.principals[0] !== "human" ||
          c.modes[0] !== "independent" ||
          c.permissions?.some((r) => r.requestWith || r.delegateWith || r.recipientWith),
      )
    )
      throw new HeimdallError("invalid_argument");
    humanClients = clients;
  }
  const authorityConfig =
    options.authority === undefined
      ? undefined
      : captureAuthority(options.authority, identity, known);
  const oauthConfig = captureOAuth(options.oauth, authorityConfig?.registry ?? humanClients, known);
  const resourceActivation = captureResourceAccess(
    manifest,
    artifact,
    options.resourceManagement,
    options.resourcePolicies,
  );
  if (
    resourceActivation &&
    (resourceAccess ||
      !managed ||
      !workspace ||
      !operations ||
      !boundSessions ||
      !(authorityConfig || humanClients))
  )
    throw new HeimdallError("invalid_argument");
  const modelForBinding = capturePreviousRolePolicyModels(deployment, options.rolePolicy, key);
  const roleOptions =
    options.rolePolicy === undefined
      ? undefined
      : options.rolePolicy &&
        Object.freeze({
          authorize: options.rolePolicy.authorize,
          authorizeGrant: options.rolePolicy.authorizeGrant,
          authorizeMaintenance: options.rolePolicy.authorizeMaintenance,
          verifyQuiescence: options.rolePolicy.verifyQuiescence,
        });
  if (
    (options.rolePolicy !== undefined) !== !!artifact.rolePolicy ||
    (artifact.rolePolicy &&
      (!roleOptions ||
        Object.values(roleOptions).some((v) => typeof v !== "function") ||
        !managed ||
        !workspace ||
        !operations ||
        !boundSessions ||
        !(authorityConfig || humanClients)))
  )
    throw new HeimdallError("invalid_argument");
  const freshnessMs = identity ? 0 : (options.identityFreshnessMs ?? 60000);
  const profile = config.transportProfile ?? "production";
  const directory =
    options.membershipDirectory === undefined
      ? undefined
      : createMembershipDirectory(
          options.membershipDirectory,
          manifest.permissions,
          config.issuer,
          profile,
        );
  if (directory && (!operations || !workspace || !managed))
    throw new HeimdallError("invalid_argument");
  return {
    config,
    manifest,
    artifact,
    permissionBatchSize: options.permissionBatchSize ?? 50,
    resourceAccess,
    ready,
    append,
    appendBatch,
    gate,
    managed,
    workspace,
    browser,
    secret,
    key,
    policyVersion,
    tenantSSOPolicy,
    authorize,
    authorizeLifecycle,
    authorizeRetirement,
    authorizeImport,
    authorizeOwnerImport,
    operations,
    authorizeExport,
    scanExport,
    snapshotExport,
    freshnessMs,
    identity,
    boundSessions,
    authorityConfig,
    roleOptions,
    resourceActivation,
    modelForBinding,
    humanClients,
    oauthConfig,
    profile,
    directory,
  };
}

export function initializeRuntime(
  configJSON: string,
  manifestJSON: string,
  options: RuntimeOptions,
  caller: AbortSignal,
  lifetime?: AbortSignal,
) {
  return Effect.gen(function* () {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(5000)]);
    const {
      config,
      manifest,
      artifact,
      permissionBatchSize,
      resourceAccess,
      ready,
      append,
      appendBatch,
      gate,
      managed,
      workspace,
      browser,
      secret,
      key,
      policyVersion,
      tenantSSOPolicy,
      authorize,
      authorizeLifecycle,
      authorizeRetirement,
      authorizeImport,
      authorizeOwnerImport,
      operations,
      authorizeExport,
      scanExport,
      snapshotExport,
      freshnessMs,
      identity,
      boundSessions,
      authorityConfig,
      roleOptions,
      resourceActivation,
      modelForBinding,
      humanClients,
      oauthConfig,
      profile,
      directory,
    } = yield* domainSync(() => configureRuntime(configJSON, manifestJSON, options, signal));
    yield* providerPromise(() => bounded(ready, signal), signal);
    const metadata = yield* providerPromise(
      () => bounded((s) => discoverOIDC(config.issuer, profile, s), signal),
      signal,
    );
    // The identity-status implementation uses the pinned ZITADEL introspection route.
    if (
      metadata.introspection_endpoint !==
      config.issuer.replace(/\/$/, "") + "/oauth/v2/introspect"
    )
      return yield* Effect.fail(new HeimdallError("unavailable"));
    const model = yield* domainSync(
      () => new PinnedModel({ ...config.openfga, profile }, manifest, config, artifact, key),
    );
    yield* providerPromise(() => bounded((s) => model.verify(s), signal), signal);
    yield* domainSync(() => checkCancellation(signal));
    const authentication = yield* domainSync(
      () =>
        new AuditedAuthentication(
          {
            issuer: config.issuer,
            audience: config.audience,
            jwksUri: metadata.jwks_uri,
            profile,
            productId: config.productId,
            environment: config.environment,
            clientId: config.clientId,
            policyVersion,
            freshnessMs,
          },
          secret,
          gate,
          append,
          Date.now,
          tenantSSOPolicy,
          lifetime,
          appendBatch,
        ),
    );
    const controls = policyAdministration({
      auth: authentication,
      productId: config.productId,
      environment: config.environment,
      issuer: config.issuer,
      modelId: config.openfga.modelId,
      manifestVersion: config.manifestVersion,
      policyVersion,
      model,
      append,
    });
    const rolesRuntime = yield* domainSync(() =>
      createRolePolicyRuntime({
        ...(modelForBinding ? { modelForBinding } : {}),
        productId: config.productId,
        environment: config.environment,
        graph: model,
        ...(roleOptions && boundSessions && artifact.rolePolicy
          ? {
              pool: boundSessions.pool,
              options: roleOptions,
              definition: {
                mapping: artifact.rolePolicy,
                binding: {
                  storeId: config.openfga.storeId,
                  modelId: config.openfga.modelId,
                  modelHash: artifact.modelHash,
                  manifestVersion: config.manifestVersion,
                },
              },
            }
          : {}),
        verifyActor: (scope, actor, action, signal) =>
          controls.verify(actor, scope.workspaceId, "role_policy." + action, signal),
        hasPermission: (scope, actor, p, signal) =>
          tenant(scope.workspaceId).promise.can(actor, p, { signal }),
        audit: (scope, actor, event) =>
          controls.audit(
            actor,
            scope.workspaceId,
            "role_policy." + event.action,
            event.phase,
            event.operationId,
            [
              event.role ?? "",
              event.target ?? "",
              event.permissions ?? [],
              event.recovery ?? false,
            ],
          ),
      }),
    );
    if (rolesRuntime && managed) {
      yield* providerPromise(() => bounded(rolesRuntime.ready, signal), signal);
      yield* domainSync(() => model.bindMembership(rolesRuntime.membershipTuple));
      const allows = managed.allows;
      managed.allows = async (id, s) => (await allows(id, s)) && rolesRuntime.allows(id, s);
    }
    const records =
      resourceActivation && boundSessions && managed
        ? yield* domainPromise(() =>
            bounded(
              (s) =>
                createResourceAccess(
                  resourceActivation,
                  {
                    auth: authentication,
                    pool: boundSessions.pool,
                    model,
                    controls,
                    allows: managed.allows,
                    version: policyVersion,
                    issuer: config.issuer,
                    scope: {
                      productId: config.productId,
                      environment: config.environment,
                      storeId: config.openfga.storeId,
                      modelId: config.openfga.modelId,
                      modelHash: artifact.modelHash,
                      manifestVersion: config.manifestVersion,
                    },
                  },
                  s,
                ),
              signal,
            ),
          )
        : undefined;
    const onboarding =
      operations &&
      managedOnboarding(
        configJSON,
        manifestJSON,
        config,
        policyVersion,
        operations,
        authentication,
        key,
        gate,
        authorize,
      );
    const exportManagedPage: ExportCall = (token, request, call) => {
      if (!(call?.signal instanceof AbortSignal))
        return Promise.reject(new HeimdallError("invalid_argument"));
      return authentication.runManagedExport(
        token,
        request,
        config.openfga.modelId,
        config.manifestVersion,
        authorizeExport!,
        scanExport!,
        call.signal,
      );
    };
    const exportManagedInventory: ExportCall = (token, request, call) => {
      if (!(call?.signal instanceof AbortSignal))
        return Promise.reject(new HeimdallError("invalid_argument"));
      return authentication.runManagedInventory(
        token,
        request,
        config.openfga.modelId,
        config.manifestVersion,
        authorizeExport!,
        snapshotExport!,
        call.signal,
      );
    };
    let authority: Awaited<ReturnType<typeof createAuthority>> | undefined;
    function tenant(id: string) {
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(id))
        throw new HeimdallError("invalid_argument");
      const isActive = (signal: AbortSignal) =>
        managed
          ? providerPromise(() => bounded((s) => managed.allows(id, s), signal), signal)
          : Effect.succeed(true);
      const can = (
        actor: DecisionActor | OAuthPrincipal,
        permission: string,
        signal: AbortSignal,
      ) => {
        if (typeof permission !== "string" || !Object.hasOwn(artifact.permissions, permission))
          return Effect.fail(new HeimdallError("invalid_argument"));
        return authentication.checkPermissionEffect(
          actor,
          id,
          permission,
          config.openfga.modelId,
          config.manifestVersion,
          (operation) =>
            Effect.gen(function* () {
              if (!(yield* isActive(operation))) return false;
              const user = yield* domainSync(() => encodeIdentity(actor.issuer, actor.subject));
              return yield* providerPromise(
                () => bounded((s) => model.check(user, id, permission, s), operation),
                operation,
              );
            }),
          signal,
          undefined,
          undefined,
          false,
          { permission },
        );
      };
      const snapshotSource: SnapshotSource = {
        modelId: config.openfga.modelId,
        manifestVersion: config.manifestVersion,
        permissions: artifact.permissions,
        batchSize: permissionBatchSize,
        async state(signal) {
          const current = await workspace?.(id, signal);
          if (current?.mutationBlocked) throw new HeimdallError("unavailable");
          const active =
            (!workspace || current?.lifecycle === "active") &&
            (!managed || (await managed.allows(id, signal)));
          return { active, ...(current ? { revision: current.revision } : {}) };
        },
        batch: (user, actions, signal) => model.checkBatch(user, id, actions, signal),
      };
      const checkPermissions = (
        actor: DecisionActor,
        actions: readonly string[],
        signal: AbortSignal,
      ) =>
        !Array.isArray(actions)
          ? Effect.fail(new HeimdallError("invalid_argument"))
          : authentication.snapshotEffect(actor, id, snapshotSource, actions, signal);
      const permissions = (actor: DecisionActor, signal: AbortSignal) =>
        Effect.map(
          authentication.snapshotEffect(actor, id, snapshotSource, undefined, signal),
          (decisions) => decisions.filter((d) => d.allowed).map((d) => d.permission),
        );
      const knownResource = (type: string, permission: string) =>
        typeof type === "string" &&
        artifact.resources &&
        Object.hasOwn(artifact.resources, type) &&
        typeof permission === "string" &&
        Object.hasOwn(artifact.resources[type]!.permissions, permission);
      const checkResource = (
        actor: DecisionActor,
        type: string,
        resourceId: string,
        permission: string,
        signal: AbortSignal,
        parent?: string,
        conditions: ResourceConditions = {},
        loadConditions?: ResourceConditionsSource,
      ) => {
        if (
          (!records && !resourceAccess) ||
          !knownResource(type, permission) ||
          typeof resourceId !== "string" ||
          !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(resourceId)
        )
          return Effect.fail(new HeimdallError("invalid_argument"));
        const ref = Object.freeze({ workspaceId: id, type, id: resourceId });
        if (records)
          return domainPromise(
            async () =>
              (
                await records.check(
                  actor,
                  ref,
                  permission,
                  conditions,
                  signal,
                  parent,
                  false,
                  loadConditions,
                )
              ).allowed,
          );
        if (
          !resourceAccess ||
          loadConditions !== undefined ||
          conditions.attributes !== undefined ||
          conditions.incarnation !== undefined
        )
          return Effect.fail(new HeimdallError("invalid_argument"));
        return authentication.checkPermissionEffect(
          actor,
          id,
          `${type}.${permission}`,
          config.openfga.modelId,
          config.manifestVersion,
          (signal) =>
            Effect.gen(function* () {
              if (!(yield* isActive(signal))) return false;
              const active = yield* providerPromise(
                () => bounded((s) => resourceAccess(ref, s), signal),
                signal,
              );
              if (typeof active !== "boolean")
                return yield* Effect.fail(new HeimdallError("unavailable"));
              if (!active) return false;
              const user = yield* domainSync(() => encodeIdentity(actor.issuer, actor.subject));
              return yield* providerPromise(
                () =>
                  bounded(
                    (s) => model.checkResource(user, id, type, resourceId, permission, s),
                    signal,
                  ),
                signal,
              );
            }),
          signal,
          parent,
          { type: `resource_${type}`, id: resourceId },
          false,
          { permission, resourceType: type, resourceId },
        );
      };
      const resource = (type: string, resourceId: string) => {
        const can = (
          actor: DecisionActor,
          permission: string,
          signal: AbortSignal,
          conditions?: ResourceConditions,
        ) => checkResource(actor, type, resourceId, permission, signal, undefined, conditions);
        const require = (
          actor: DecisionActor,
          permission: string,
          signal: AbortSignal,
          conditions?: ResourceConditions,
        ) => requireAllowed(can(actor, permission, signal, conditions));
        return { can, require };
      };
      const roles = (actor: Principal, signal: AbortSignal) =>
        Effect.gen(function* () {
          const result: string[] = [];
          yield* authentication.checkPermissionEffect(
            actor,
            id,
            "roles.list",
            config.openfga.modelId,
            config.manifestVersion,
            (operation, parent) =>
              Effect.gen(function* () {
                if (!(yield* isActive(operation))) return false;
                const user = yield* domainSync(() => encodeIdentity(actor.issuer, actor.subject));
                for (const role of Object.keys(artifact.roles).sort()) {
                  const allowed = yield* authentication.checkPermissionEffect(
                    actor,
                    id,
                    "role." + role,
                    config.openfga.modelId,
                    config.manifestVersion,
                    (signal) =>
                      Effect.gen(function* () {
                        if (!(yield* isActive(signal))) return false;
                        return yield* providerPromise(
                          () => bounded((s) => model.checkRole(user, id, role, s), signal),
                          signal,
                        );
                      }),
                    operation,
                    parent,
                  );
                  if (allowed) result.push(role);
                }
                if (managed && result.length && !(yield* isActive(operation))) result.length = 0;
                return result.length > 0;
              }),
            signal,
          );
          return result;
        });
      const require = (
        actor: DecisionActor | OAuthPrincipal,
        permission: string,
        signal: AbortSignal,
      ) => requireAllowed(can(actor, permission, signal));
      const administration =
        operations &&
        workspace &&
        managedMemberships(
          id,
          config,
          manifest.ownerRole,
          policyVersion,
          operations,
          { get: workspace },
          authentication,
          model,
          gate,
          authorizeImport,
          manifest.multipleOwners ? { authorizeImport: authorizeOwnerImport } : undefined,
          authorizeRetirement,
          directory && managed ? { policy: directory, allows: managed.allows } : undefined,
          {
            boundIdentity: boundSessions !== undefined,
            ...(rolesRuntime ? { requireRoleBinding: rolesRuntime.requireBinding } : {}),
          },
        );
      const setLifecycle = async (
        actor: Principal,
        action: "suspend" | "resume",
        call: { signal: AbortSignal },
      ) => {
        if (!operations || !workspace || !(call?.signal instanceof AbortSignal))
          throw new HeimdallError("invalid_argument");
        const signal = AbortSignal.any([call.signal, AbortSignal.timeout(30_000)]);
        checkCancellation(signal);
        const observed: { workspace?: ManagedWorkspace | null } = {};
        const allowed = await authentication.checkPermission(
          actor,
          id,
          "workspace." + action,
          config.openfga.modelId,
          config.manifestVersion,
          async (operation) => {
            if (!authorizeLifecycle) return false;
            observed.workspace = await workspace(id, operation);
            const current = observed.workspace;
            if (
              rolesRuntime &&
              current &&
              (current.lifecycle === "active" || current.lifecycle === "suspended") &&
              !(action === "resume" && current.mutationBlocked)
            )
              await rolesRuntime.requireBinding(id, current.revision, operation);
            return (
              (await bounded((s) => authorizeLifecycle(actor, id, action, s), operation)) === true
            );
          },
          signal,
        );
        if (!allowed) throw new HeimdallError("forbidden");
        const record = observed.workspace;
        if (!record) throw new HeimdallError("not_found");
        if (
          !["active", "suspended"].includes(record.lifecycle) ||
          (action === "resume" && record.mutationBlocked)
        )
          throw new HeimdallError("conflict");
        await operations.setWorkspaceLifecycle(
          record,
          action === "suspend" ? "suspended" : "active",
          actor,
          {
            eventId: randomUUID(),
            requestId: randomUUID(),
            policyVersion,
            recordedAt: Math.max(Date.now(), record.updatedAt),
          },
          signal,
        );
      };
      const rolePolicy = rolesRuntime?.tenant(id);
      const recoverResource = records?.administration.recover;
      const guardClients =
        identity && boundSessions && managed
          ? (authorityConfig?.registry ?? humanClients)
          : undefined;
      const promise: Tenant = Object.freeze({
        guard:
          guardClients && managed
            ? tenantGuard({
                clients: guardClients,
                auth: authentication,
                scope: {
                  productId: config.productId,
                  environment: config.environment,
                  workspaceId: id,
                },
                model,
                modelId: config.openfga.modelId,
                manifestVersion: config.manifestVersion,
                permissions: artifact.permissions,
                active: (s) => managed.allows(id, s),
                resource: async (actor, _request, check, parent, s) => {
                  if (!records || !check.resource) throw new HeimdallError("invalid_argument");
                  const { type, id: businessId, incarnation } = check.resource;
                  return records.check(
                    actor,
                    { workspaceId: id, type, id: businessId },
                    check.permission,
                    { incarnation, ...(check.attributes ? { attributes: check.attributes } : {}) },
                    s,
                    parent,
                    true,
                  );
                },
              })
            : () => {
                throw new HeimdallError("invalid_argument");
              },
        ...(recoverResource
          ? {
              recoverResource: (
                actor: Principal,
                input: ResourceRecoveryInput,
                call: { signal: AbortSignal },
              ) => recoverResource(id, actor, input, call),
            }
          : {}),
        ...(rolePolicy ? { rolePolicy } : {}),
        ...authority?.tenant(id),
        permissions: (actor: DecisionActor, call: { signal: AbortSignal }) =>
          runRequest(call, (signal) => permissions(actor, signal)),
        checkPermissions: (
          actor: DecisionActor,
          actions: readonly string[],
          call: { signal: AbortSignal },
        ) => runRequest(call, (signal) => checkPermissions(actor, actions, signal)),
        ...(administration
          ? {
              ...administration,
              memberships: Object.freeze({
                ...administration.memberships,
                ...(rolePolicy
                  ? {
                      assignWorkspaceRole: rolePolicy.assign,
                      unassignWorkspaceRole: rolePolicy.unassign,
                    }
                  : {}),
                list: (actor: Principal, query: MemberQuery) =>
                  runRequest(query, (signal) =>
                    domainPromise(() =>
                      administration.memberships.list(actor, { ...query, signal }),
                    ),
                  ),
              }),
              suspend: (actor: Principal, call: { signal: AbortSignal }) =>
                setLifecycle(actor, "suspend", call),
              resume: (actor: Principal, call: { signal: AbortSignal }) =>
                setLifecycle(actor, "resume", call),
            }
          : {}),
        roles: (actor: Principal, call: { signal: AbortSignal }) =>
          runRequest(call, (signal) => roles(actor, signal)),
        resource(type: string, resourceId: string): Resource {
          const access = resource(type, resourceId);
          return Object.freeze({
            ...(records
              ? records.administration.forResource({ workspaceId: id, type, id: resourceId })
              : {}),
            can: (actor: DecisionActor, permission: string, call: ResourceCall) =>
              runRequest(call, (signal) => access.can(actor, permission, signal, call)),
            require: (actor: DecisionActor, permission: string, call: ResourceCall) =>
              runRequest(call, (signal) => access.require(actor, permission, signal, call)),
          });
        },
        createResourceDiscovery(
          type: string,
          permission: string,
          options: ResourceDiscoveryOptions,
        ) {
          const query = options?.queryKey;
          const conditions = options?.conditions;
          if (
            (!records && !resourceAccess) ||
            !knownResource(type, permission) ||
            typeof options?.source?.scan !== "function" ||
            (conditions !== undefined && (!records || typeof conditions !== "function")) ||
            typeof query !== "string" ||
            !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(query)
          )
            throw new HeimdallError("invalid_argument");
          const scan = options.source.scan.bind(options.source);
          const loadConditions = conditions?.bind(options);
          return workspaceDiscovery(
            {
              ...options,
              source: {
                async scan(input, call) {
                  const page = await scan(input, call);
                  if (!Array.isArray(page?.items) || page.items.length > input.limit)
                    throw new HeimdallError("unavailable");
                  return {
                    exhausted: page.exhausted,
                    items: page.items.map((item) => ({
                      workspace: item?.resource,
                      position: item?.position,
                    })),
                  };
                },
              },
            },
            {
              productId: config.productId,
              environment: config.environment,
              modelId: config.openfga.modelId,
              manifestVersion: config.manifestVersion,
            },
            authentication,
            model,
            undefined,
            {
              workspaceId: id,
              scope: [id, type, permission, query, config.manifestVersion].join(":"),
              before: async (user, signal) =>
                (!managed || (await managed.allows(id, signal))) &&
                model.checkMembership(user, id, signal),
              check: (actor, resourceId, signal, parent) =>
                Effect.runPromise(
                  checkResource(
                    actor,
                    type,
                    resourceId,
                    permission,
                    signal,
                    parent,
                    undefined,
                    loadConditions
                      ? (record, operation) => loadConditions(record, actor, operation)
                      : undefined,
                  ),
                ),
            },
          );
        },
        can: (
          actor: DecisionActor | OAuthPrincipal,
          permission: string,
          call: { signal: AbortSignal },
        ) => runRequest(call, (signal) => can(actor, permission, signal)),
        require: (
          actor: DecisionActor | OAuthPrincipal,
          permission: string,
          call: { signal: AbortSignal },
        ) => runRequest(call, (signal) => require(actor, permission, signal)),
      });
      return { promise, can, require, roles, resource, permissions, checkPermissions };
    }
    function createSessions(options: SessionOptions, caller: AbortSignal) {
      return Effect.gen(function* () {
        if (
          !browser ||
          !manifest.clients[config.clientKey]?.redirectUris.includes(options?.callbackUrl) ||
          !options.zitadelAPIAudience
        )
          return yield* Effect.fail(new HeimdallError("invalid_argument"));
        const operation = AbortSignal.any([caller, AbortSignal.timeout(5000)]);
        const { callbackUrl, zitadelAPIAudience, ...sessionOptions } = options;
        const clientSecret = yield* providerPromise(() => bounded(secret, operation), operation);
        const login = yield* domainPromise(() =>
          bounded(
            (s) =>
              createBrowserLoginHTTP(
                {
                  issuer: config.issuer,
                  audience: config.audience,
                  clientId: config.clientId,
                  profile,
                  productId: config.productId,
                  environment: config.environment,
                  returnToKey: "default",
                  clientSecret,
                  redirectUri: callbackUrl,
                  zitadelAPIAudience,
                },
                browser.login,
                s,
                lifetime,
              ),
            operation,
          ),
        );
        const { authenticateEffect, ...routes } = yield* domainSync(() =>
          browserSession(
            login,
            authentication,
            browser.sessions,
            sessionOptions,
            Date.now,
            tenantSSOPolicy,
          ),
        );
        return {
          routes,
          promise: Object.freeze({
            ...routes,
            authenticate: async (request: Request) =>
              (await routes.authenticate(request)) as Principal,
          }),
          authenticate: (request: Request, signal: AbortSignal) =>
            authenticateEffect(request, signal).pipe(Effect.map((actor) => actor as Principal)),
        };
      });
    }
    const verify = (raw: string, signal: AbortSignal) =>
      authentication
        .verifyEffect(raw, "bearer", signal)
        .pipe(Effect.map((actor) => actor as Principal));
    const bound =
      identity && boundSessions
        ? yield* providerPromise(
            () =>
              createBoundIdentity(
                {
                  auth: authentication,
                  ...(authorityConfig ? { agentClients: authorityConfig.agentClients } : {}),
                  storage: boundSessions,
                  append,
                  tenant: (id) => tenant(id).promise,
                  scope: Object.freeze({
                    productId: config.productId,
                    environment: config.environment,
                    issuer: config.issuer,
                    audience: config.audience,
                  }),
                  clientId: config.clientId,
                  profile,
                  clientSecret: secret,
                  tenantSSO: tenantSSOPolicy,
                  manifestVersion: config.manifestVersion,
                  modelId: config.openfga.modelId,
                  roles: new Set(Object.keys(manifest.roles)),
                  ownerRole: manifest.ownerRole,
                  tokenEndpoint: metadata.token_endpoint,
                  revocationEndpoint: metadata.revocation_endpoint,
                },
                identity,
                signal,
              ),
            signal,
          )
        : undefined;
    if (humanClients) yield* domainSync(() => authentication.enableClients(humanClients));
    if (authorityConfig) {
      if (!bound || !boundSessions || !managed)
        return yield* Effect.fail(new HeimdallError("invalid_argument"));
      const dependencies = {
        scope: Object.freeze({
          issuer: config.issuer,
          productId: config.productId,
          environment: config.environment,
          audience: config.audience,
        }),
        auth: authentication,
        bound,
        model,
        allows: managed.allows,
        resourceAccess,
        ...(records ? { managedResource: records.live } : {}),
        profile,
        policyVersion,
        append,
        modelId: config.openfga.modelId,
        manifestVersion: config.manifestVersion,
        clientId: config.clientId,
        clientSecret: secret,
        pool: boundSessions.pool,
      };
      authority = yield* providerPromise(
        () => bounded((s) => createAuthority(dependencies, authorityConfig, s), signal),
        signal,
      );
    }
    const resolveOAuth = yield* domainSync(() =>
      oauthConfig?.(
        { productId: config.productId, environment: config.environment, profile },
        {
          issuer: config.issuer,
          jwksUri: metadata.jwks_uri,
          introspectionEndpoint: metadata.introspection_endpoint,
          clientId: config.clientId,
          clientSecret: secret,
        },
        lifetime,
      ),
    );
    const oauth =
      resolveOAuth &&
      ((credential: OAuthCredential, caller: AbortSignal) =>
        authentication
          .verifyOAuth((s) => resolveOAuth(credential, s), caller)
          .pipe(Effect.map((actor) => actor as OAuthPrincipal)));
    const promise: Heimdall = Object.freeze({
      ...(oauth
        ? {
            oauth: Object.freeze({
              authenticate: (credential: OAuthCredential, call: { signal: AbortSignal }) =>
                runRequest(call, (signal) => oauth(credential, signal)),
            }),
          }
        : {}),
      ...authority?.api,
      ...bound?.api,
      ...(onboarding
        ? {
            onboarding,
            reconcile: onboarding.reconcile,
            operationMetrics: onboarding.operationMetrics,
          }
        : {}),
      ...(authorizeExport ? { exportManagedPage, exportManagedInventory } : {}),
      async verifyEnterpriseProviderTest(
        actor: Principal,
        verificationWorkspaceId: string,
        candidate: TenantSSOPolicy,
        request: { signal: AbortSignal },
      ) {
        if (
          !(request?.signal instanceof AbortSignal) ||
          !candidate ||
          ![
            verificationWorkspaceId,
            candidate.organizationId,
            candidate.providerId,
            candidate.policyVersion,
          ].every((v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(v)) ||
          (candidate.protocol !== "saml" && candidate.protocol !== "oidc") ||
          !Number.isSafeInteger(candidate.maxAgeMs) ||
          candidate.maxAgeMs <= 0
        )
          throw new HeimdallError("invalid_argument");
        await authentication.verifyEnterpriseProviderTest(
          actor,
          verificationWorkspaceId,
          candidate,
          request.signal,
        );
      },
      createWorkspaceDiscovery(options: DiscoveryOptions) {
        return workspaceDiscovery(
          options,
          {
            productId: config.productId,
            environment: config.environment,
            modelId: config.openfga.modelId,
            manifestVersion: config.manifestVersion,
          },
          authentication,
          model,
          managed,
        );
      },
      tenant: (id: string) => tenant(id).promise,
      createSessions: (options: SessionOptions, call: { signal: AbortSignal }) =>
        runRequest(call, (signal) =>
          createSessions(options, signal).pipe(Effect.map(({ promise }) => promise)),
        ),
      tokens: Object.freeze({
        verify: (raw: string, call: { signal: AbortSignal }) =>
          runRequest(call, (signal) => verify(raw, signal)),
      }),
    });
    return { promise, tenant, verify, oauth, createSessions, bound: bound?.api };
  });
}
