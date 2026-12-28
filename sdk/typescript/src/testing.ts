import { parseManifest } from "./internal/configuration.js";
import { validateEndpoint } from "./internal/endpoints.js";
import { checkCancellation, HeimdallError } from "./internal/errors.js";
import { ClientRegistry, type ClientPolicy } from "./internal/execution/client-policy.js";
import { encodeIdentity } from "./internal/identity-encoding.js";
import { validateManifestBinding } from "./internal/manifest.js";
import { snapshotActions } from "./internal/permission-actions.js";
import { grantedScopes } from "./internal/scopes.js";
import type { DecisionActor, Principal, Tenant } from "./runtime.js";

export type TestIdentity = Readonly<{
  label: string;
  subject: string;
  clientId: string;
  grantedScopes?: readonly string[];
  /** Unix timestamp in milliseconds, exclusive. */
  expiresAt: number;
}>;

export type TestMembership = Readonly<{
  workspaceId: string;
  subject: string;
  roles: readonly string[];
}>;

export type TestHeimdallOptions = Readonly<{
  issuer: string;
  environment: string;
  policyVersion: string;
  clientPolicies: readonly ClientPolicy[];
  identities: readonly TestIdentity[];
  members: readonly TestMembership[];
  /** Current Unix time in milliseconds. */
  clock: () => number;
  identityFreshnessMs?: number;
}>;

export type TestDependency = "identity" | "authorization" | "audit";

type UnsupportedFeature = "resource" | "workspace role policy" | "client policy";

export class UnsupportedTestFeatureError extends Error {
  readonly code = "unsupported";
  constructor(readonly feature: UnsupportedFeature) {
    super(`Unsupported Heimdall testing feature (${feature})`);
    this.name = "UnsupportedTestFeatureError";
  }
}

type TestTenant = Pick<Tenant, "can" | "require" | "roles" | "permissions" | "checkPermissions"> & {
  resource(type: string, id: string): never;
};

export type TestHeimdall = Readonly<{
  authenticate(label: string, call: { signal: AbortSignal }): Promise<Principal>;
  tenant(workspaceId: string): Readonly<TestTenant>;
  setFailure(dependency: TestDependency, failed: boolean): void;
}>;

const identifier = /^[A-Za-z0-9_-]{1,128}(?![\s\S])/;
const environmentId = /^[a-z][a-z0-9_-]{0,63}(?![\s\S])/;
const invalid = () => new HeimdallError("invalid_argument");
const validTime = (value: number) => Number.isSafeInteger(value) && value >= 0;

function checkCall(call: { signal: AbortSignal }) {
  if (!(call?.signal instanceof AbortSignal)) throw invalid();
  checkCancellation(call.signal);
}

function checkFields(value: object, allowed: readonly string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw invalid();
}

function includesRule<T>(values: readonly T[] | undefined, test: (value: T) => boolean) {
  return Array.isArray(values) && values.some(test);
}

/** Create isolated fixtures for workspace-level access through independent human clients. */
export function createTestHeimdall(
  manifestJSON: string,
  options: TestHeimdallOptions,
): TestHeimdall {
  checkFields(options, [
    "issuer",
    "environment",
    "policyVersion",
    "clientPolicies",
    "identities",
    "members",
    "clock",
    "identityFreshnessMs",
  ]);
  const { issuer, environment, policyVersion, clientPolicies, identities, members, clock } =
    options;
  const freshness =
    options.identityFreshnessMs === undefined ? 60_000 : options.identityFreshnessMs;
  if (
    typeof issuer !== "string" ||
    typeof environment !== "string" ||
    !environmentId.test(environment) ||
    typeof policyVersion !== "string" ||
    !identifier.test(policyVersion) ||
    !Array.isArray(clientPolicies) ||
    !Array.isArray(identities) ||
    !Array.isArray(members) ||
    typeof clock !== "function" ||
    !validTime(freshness) ||
    freshness > 60_000
  )
    throw invalid();
  validateEndpoint(issuer, "loopback");

  const manifest = parseManifest(manifestJSON);
  const clientKey = Object.keys(manifest.clients)[0]!;
  const { productId } = manifest;
  validateManifestBinding(manifest, {
    productId,
    manifestVersion: manifest.version,
    clientKey,
    transportProfile: manifest.clients[clientKey]!.transportProfile ?? "production",
  });
  if (manifest.resources) throw new UnsupportedTestFeatureError("resource");
  if (manifest.rolePolicy || manifest.workspaceRoleControls)
    throw new UnsupportedTestFeatureError("workspace role policy");

  const catalog = Object.fromEntries(manifest.permissions.map((permission) => [permission, true]));
  const known = (permission: string) => Object.hasOwn(catalog, permission);
  for (const client of clientPolicies as readonly ClientPolicy[]) {
    if (
      includesRule(client?.principals, (kind) => kind === "agent") ||
      includesRule(client?.modes, (mode) => mode === "delegated" || mode === "instructed") ||
      includesRule(client?.administration, (operation) => operation !== "roles.list") ||
      includesRule(
        client?.permissions,
        (rule) =>
          rule &&
          [rule.resourceType, rule.delegateWith, rule.requestWith, rule.recipientWith].some(
            (field) => field !== undefined,
          ),
      )
    )
      throw new UnsupportedTestFeatureError("client policy");
  }
  const clients = new ClientRegistry(
    clientPolicies,
    (permission, type) => !type && known(permission),
  );
  const fixtures = new Map<string, Omit<TestIdentity, "label">>();
  for (const fixture of identities) {
    checkFields(fixture, ["label", "subject", "clientId", "grantedScopes", "expiresAt"]);
    const { label, subject, clientId, expiresAt } = fixture;
    const scopes = fixture.grantedScopes === undefined ? [] : fixture.grantedScopes;
    if (
      typeof label !== "string" ||
      !identifier.test(label) ||
      fixtures.has(label) ||
      typeof subject !== "string" ||
      subject.startsWith("heimdall_agent_") ||
      !clients.accepts(clientId, "human", "independent") ||
      !validTime(expiresAt) ||
      !Array.isArray(scopes) ||
      scopes.some((scope) => typeof scope !== "string" || !scope || scope.includes(" "))
    )
      throw invalid();
    encodeIdentity(issuer, subject);
    try {
      fixtures.set(label, {
        subject,
        clientId,
        expiresAt,
        grantedScopes: grantedScopes(scopes.join(" ")),
      });
    } catch {
      throw invalid();
    }
  }

  const memberships = new Map<string, Map<string, { roles: string[]; permissions: Set<string> }>>();
  for (const member of members) {
    checkFields(member, ["workspaceId", "subject", "roles"]);
    const { workspaceId, subject, roles } = member;
    encodeIdentity(issuer, subject);
    const workspace = memberships.get(workspaceId) ?? new Map();
    if (
      typeof workspaceId !== "string" ||
      !identifier.test(workspaceId) ||
      subject.startsWith("heimdall_agent_") ||
      workspace.has(subject) ||
      !Array.isArray(roles) ||
      new Set(roles).size !== roles.length ||
      roles.some((role) => typeof role !== "string" || !Object.hasOwn(manifest.roles, role))
    )
      throw invalid();
    workspace.set(subject, {
      roles: [...roles].sort(),
      permissions: new Set(roles.flatMap((role: string) => manifest.roles[role]!)),
    });
    memberships.set(workspaceId, workspace);
  }

  const issued = new WeakSet<object>();
  const failures = new Set<TestDependency>();
  const now = () => {
    let at: number;
    try {
      at = clock();
    } catch {
      throw new HeimdallError("unavailable");
    }
    if (!validTime(at)) throw new HeimdallError("unavailable");
    return at;
  };
  const audit = () => {
    if (failures.has("audit")) throw new HeimdallError("audit_unavailable");
  };
  const checkCurrent = (actor: Pick<DecisionActor, "expiresAt" | "identityValidatedAt">) => {
    if (failures.has("identity")) throw new HeimdallError("unavailable");
    const at = now();
    if (at >= actor.expiresAt) throw new HeimdallError("unauthenticated");
    if (at < actor.identityValidatedAt || at - actor.identityValidatedAt >= (freshness || 5000))
      throw new HeimdallError("unavailable");
  };
  const readGrants = () => {
    if (failures.has("authorization")) throw new HeimdallError("unavailable");
  };

  return Object.freeze({
    async authenticate(label, call) {
      checkCall(call);
      audit();
      const fixture = fixtures.get(label);
      if (!fixture) throw new HeimdallError("unauthenticated");
      if (failures.has("identity")) throw new HeimdallError("unavailable");
      const at = now();
      if (at >= fixture.expiresAt) throw new HeimdallError("unauthenticated");
      checkCall(call);
      const principal = Object.freeze({
        ...fixture,
        issuer,
        environment,
        policyVersion,
        productId,
        kind: "human",
        identityValidatedAt: at,
      }) as Principal;
      issued.add(principal);
      return principal;
    },
    setFailure(dependency, failed) {
      if (
        (dependency !== "identity" && dependency !== "authorization" && dependency !== "audit") ||
        typeof failed !== "boolean"
      )
        throw invalid();
      if (failed) failures.add(dependency);
      else failures.delete(dependency);
    },
    tenant(workspaceId) {
      if (typeof workspaceId !== "string" || !identifier.test(workspaceId)) throw invalid();
      const workspace = memberships.get(workspaceId);
      const startDecision = (actor: object, call: { signal: AbortSignal }) => {
        checkCall(call);
        if (!issued.has(actor)) throw new HeimdallError("unauthenticated");
        audit();
      };
      const allowedByClient = (
        actor: Pick<DecisionActor, "clientId" | "grantedScopes">,
        permission: string,
      ) => !!clients.rule(actor.clientId!, permission, undefined, actor.grantedScopes);
      const snapshot = (actor: DecisionActor, actions: string[], call: { signal: AbortSignal }) => {
        startDecision(actor, call);
        checkCurrent(actor);
        const eligible = new Set(actions.filter((action) => allowedByClient(actor, action)));
        if (eligible.size) readGrants();
        const grants = workspace?.get(actor.subject)?.permissions;
        checkCall(call);
        return actions.map((permission) => ({
          permission,
          allowed: eligible.has(permission) && grants?.has(permission) === true,
        }));
      };
      const can: TestTenant["can"] = async (actor, permission, call) => {
        if (typeof permission !== "string" || !known(permission)) throw invalid();
        startDecision(actor, call);
        if (!allowedByClient(actor, permission)) return false;
        checkCurrent(actor);
        readGrants();
        const allowed = workspace?.get(actor.subject)?.permissions.has(permission) === true;
        checkCall(call);
        return allowed;
      };

      return Object.freeze<TestTenant>({
        can,
        async require(actor, permission, call) {
          if (!(await can(actor, permission, call))) throw new HeimdallError("forbidden");
        },
        async roles(actor, call) {
          startDecision(actor, call);
          if (!clients.control(actor.clientId!, "roles.list")) return [];
          checkCurrent(actor);
          readGrants();
          checkCall(call);
          return [...(workspace?.get(actor.subject)?.roles ?? [])];
        },
        async permissions(actor, call) {
          return snapshot(actor, snapshotActions(catalog, undefined), call)
            .filter((decision) => decision.allowed)
            .map((decision) => decision.permission);
        },
        async checkPermissions(actor, permissions, call) {
          if (!Array.isArray(permissions)) throw invalid();
          return snapshot(actor, snapshotActions(catalog, permissions), call);
        },
        resource() {
          throw new UnsupportedTestFeatureError("resource");
        },
      });
    },
  });
}
