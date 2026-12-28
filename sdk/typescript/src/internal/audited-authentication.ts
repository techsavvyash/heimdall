import type { ClientRegistry } from "./execution/client-policy.js";
import type { ExecutionAudit } from "./execution-audit.js";
import type { Person } from "./execution/proof.js";
import { encodeIdentity } from "./identity-encoding.js";
import { snapshotActions } from "./permission-actions.js";
import {
  auditedSnapshot,
  type PermissionDecision,
  type SnapshotSource,
} from "./permission-snapshot.js";
import { sdkVersion } from "./version.js";
import {
  validateEnterpriseEvidence,
  type EnterpriseEvidence,
  type TenantSSOPolicy,
} from "./enterprise-evidence.js";
import { maintenanceTargetType } from "./audit.js";
import { validateAuditShape } from "./audit-shape.js";
import { randomUUID } from "node:crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { OAuthAuthorization } from "./oauth-resource.js";
import { IdentityVerifier } from "./identity-verifier.js";
import {
  AuditedDecision,
  bounded,
  commitAuditEvent,
  known,
  type AuditAppendBatch,
} from "./audited-decision.js";
import { domainPromise, domainSync, failureForAudit, providerPromise } from "./effect-runtime.js";
import { checkCancellation, HeimdallError } from "./errors.js";

type Arguments = ConstructorParameters<typeof IdentityVerifier>;
export type TenantSSOPolicySource = (
  tenantId: string,
  signal: AbortSignal,
) => Promise<TenantSSOPolicy | null>;
type Principal = Awaited<ReturnType<IdentityVerifier["verify"]>>;
type BoundResolver = (
  handle: string,
  clientId: string,
  activity: boolean,
  signal: AbortSignal,
) => Promise<{
  principal: Principal;
  check: Parameters<IdentityVerifier["bindSession"]>[1];
  enterprise?: EnterpriseEvidence;
  authenticatedAt?: number;
}>;
type BusinessTarget = Readonly<{ permission: string; resourceType?: string; resourceId?: string }>;
export type ExecutionIdentity = Readonly<{
  executionId?: string;
  actor: Person;
  authority: Person;
  initiator?: Person;
  expiresAt: number;
  audit: ExecutionAudit;
  check: Parameters<IdentityVerifier["bindSession"]>[1];
  allows: (target: BusinessTarget, signal: AbortSignal) => Promise<boolean>;
}>;
type MaintenanceRequest = {
  tenantId: string | null;
  action: string;
  targetEventId: string;
  operationId: string;
  modelId: string;
  manifestVersion: number;
};
export type MaintenanceContext = Readonly<
  MaintenanceRequest & {
    productId: string;
    environment: string;
    policyVersion: string;
    actor: Readonly<{ issuer: string; subject: string }>;
  }
>;
type ExportKind = "workspaces" | "operations";
type ManagedExportScan = (
  kind: ExportKind,
  workspaceId: string | null,
  after: string | null,
  limit: number,
  signal: AbortSignal,
) => Promise<string>;
// Internal composition. Identity metadata comes only from this captured verifier.
export class AuditedAuthentication {
  private readonly verifier: IdentityVerifier;
  private resolveBinding?: BoundResolver;
  private clients?: ClientRegistry;
  private readonly authTimes = new WeakMap<Principal, number>();
  private readonly oauth = new WeakMap<Principal, OAuthAuthorization>();
  private readonly tasks = new WeakMap<Principal, ExecutionIdentity>();
  private readonly productId: string;
  private readonly environment: string;
  private readonly policyVersion: string;
  private readonly releaseWindow: number;
  private readonly clientId: string;
  private readonly enterprise = new WeakMap<Principal, EnterpriseEvidence>();
  constructor(
    config: Arguments[0],
    secret: Arguments[1],
    gate: Arguments[2],
    private readonly append: Parameters<typeof commitAuditEvent>[1],
    private readonly now: () => number = Date.now,
    private readonly tenantSSO?: TenantSSOPolicySource,
    lifetime?: AbortSignal,
    private readonly appendBatch?: AuditAppendBatch,
  ) {
    if (
      ![config.productId, config.environment].every((v) => /^[A-Za-z0-9_-]{1,64}$/.test(v)) ||
      typeof append !== "function"
    )
      throw new HeimdallError("invalid_argument");
    this.verifier = new IdentityVerifier(config, secret, gate, now, lifetime);
    this.productId = config.productId;
    this.environment = config.environment;
    this.policyVersion = config.policyVersion;
    this.clientId = config.clientId;
    this.releaseWindow = config.freshnessMs === 0 ? 5000 : (config.freshnessMs ?? 60000);
  }
  maintenanceScope() {
    return {
      productId: this.productId,
      environment: this.environment,
      policyVersion: this.policyVersion,
    };
  }
  owns(value: unknown): boolean {
    return this.ownsDecision(value) && !this.oauth.has(value as Principal);
  }
  private ownsDecision(value: unknown): boolean {
    return (
      this.verifier.owns(value) && (!this.resolveBinding || this.verifier.isBound(value as object))
    );
  }
  // Installed once while the runtime is private. All token entry points, including
  // imports and maintenance, must use the same resolver after activation.
  enableBoundSessions(resolve: BoundResolver) {
    if (this.resolveBinding || typeof resolve !== "function")
      throw new HeimdallError("invalid_argument");
    this.resolveBinding = resolve;
  }
  verifyClient(raw: string, clientId: string, signal: AbortSignal) {
    return this.verifier.verifyClient(raw, clientId, signal);
  }
  enableClients(clients: ClientRegistry) {
    if (this.clients || !this.resolveBinding || !clients)
      throw new HeimdallError("invalid_argument");
    this.clients = clients;
  }
  auditActor(p: Principal) {
    const execution = this.tasks.get(p)?.audit;
    return {
      kind: p.kind === "agent" ? "agent" : "user",
      issuer: p.issuer,
      subject: p.subject,
      ...(execution ? { execution } : this.clients && p.clientId ? { clientId: p.clientId } : {}),
    };
  }
  // Audit only the combined result. A verified session alone cannot satisfy
  // a failed OAuth grant, and the scoped actor cannot become a session actor.
  verifyOAuth(resolve: (signal: AbortSignal) => Promise<OAuthAuthorization>, caller: AbortSignal) {
    if (!this.clients || !this.resolveBinding)
      return Effect.fail(new HeimdallError("invalid_argument"));
    return this.verifyIdentity("", "oauth", caller, false, this.clientId, false, async (signal) => {
      const proof = await resolve(signal);
      const { clientId, handle, subject } = proof.link;
      const session = await this.resolveSession(handle, clientId, false, signal);
      if (session.subject !== subject) throw new HeimdallError("unauthenticated");
      const actor = this.verifier.bindOAuth(session, proof);
      const evidence = this.enterprise.get(session);
      if (evidence) this.enterprise.set(actor, evidence);
      this.oauth.set(actor, proof);
      return actor;
    });
  }
  async verifyExecution(
    resolve: (signal: AbortSignal) => Promise<ExecutionIdentity>,
    signal: AbortSignal,
  ) {
    if (!this.clients || !this.resolveBinding) throw new HeimdallError("invalid_argument");
    return Effect.runPromise(
      this.verifyIdentity("", "execution", signal, false, this.clientId, false, async (s) => {
        const task = await resolve(s);
        const { actor, audit, authority, initiator } = task;
        if (!this.clients!.accepts(audit.clientId, actor.kind, audit.mode))
          throw new HeimdallError("unauthenticated");
        const context = Object.freeze({
          mode: audit.mode,
          workspaceId: audit.workspaceId,
          authority: Object.freeze({ ...authority }),
          ...(initiator ? { initiator: Object.freeze({ ...initiator }) } : {}),
        });
        const principal = this.verifier.bindExecution(
          actor,
          actor.kind,
          audit.clientId,
          task.expiresAt,
          task.check,
          context,
        );
        this.tasks.set(principal, task);
        return principal;
      }),
    );
  }
  async currentHuman(
    actor: Principal,
    workspaceId: string,
    signal: AbortSignal,
    authorized = false,
  ) {
    if (!this.owns(actor) || this.tasks.has(actor) || actor.kind !== "human" || !actor.clientId)
      throw new HeimdallError("unauthenticated");
    await this.verifier.checkCurrent(actor, signal, workspaceId, authorized);
    if (!(await this.permitsTenant(actor, workspaceId, signal)))
      throw new HeimdallError("forbidden");
  }
  private async resolveSession(
    raw: string,
    clientId: string,
    activity: boolean,
    signal: AbortSignal,
  ) {
    if (!this.resolveBinding) throw new HeimdallError("unauthenticated");
    const { principal, check, enterprise, authenticatedAt } = await this.resolveBinding(
      raw,
      clientId,
      activity,
      signal,
    );
    if (
      principal?.clientId !== clientId ||
      (this.clients && !this.clients.accepts(clientId, "human"))
    )
      throw new HeimdallError("unauthenticated");
    const copy = this.verifier.bindSession(principal, check);
    if (enterprise) this.enterprise.set(copy, Object.freeze({ ...enterprise }));
    if (authenticatedAt) this.authTimes.set(copy, authenticatedAt);
    return copy;
  }
  sessionPrincipal<P extends Principal>(actor: P, evidence: EnterpriseEvidence): P {
    const copy = this.verifier.sessionPrincipal(actor);
    this.enterprise.set(copy, evidence);
    const time = this.authTimes.get(actor);
    if (time) this.authTimes.set(copy, time);
    return copy;
  }

  // Called only inside a fresh, audited composite decision. The user cannot
  // provide the client, the execution mode, or the verified authentication time.
  verifiedActors(principal: Principal) {
    if (!this.owns(principal) || principal.kind === "machine")
      throw new HeimdallError("unauthenticated");
    const task = this.tasks.get(principal);
    const actor = { kind: principal.kind, issuer: principal.issuer, subject: principal.subject };
    if (task) {
      if (!task.executionId) throw new HeimdallError("unauthenticated");
      return {
        identity: {
          actor: task.actor,
          authority: task.authority,
          mode: task.audit.mode,
          executionId: task.executionId,
          ...(task.initiator ? { initiator: task.initiator } : {}),
        },
      };
    }
    const authenticatedAt = this.authTimes.get(principal);
    return {
      identity: { actor, authority: actor, mode: "independent" as const },
      ...(authenticatedAt ? { authenticatedAt } : {}),
    };
  }
  allowsTarget(principal: Principal, target: Pick<BusinessTarget, "permission" | "resourceType">) {
    if (!this.owns(principal)) throw new HeimdallError("unauthenticated");
    const task = this.tasks.get(principal);
    return (
      !!target.permission &&
      (!this.clients ||
        (!!principal.clientId &&
          !!this.clients.rule(
            principal.clientId,
            target.permission,
            target.resourceType,
            task ? undefined : principal.grantedScopes,
          )))
    );
  }
  // A guard prerequisite is an internal part of the one verified instruction.
  // It is always checked against the executor's own rights and client limit.
  async admitTarget(
    principal: Principal,
    target: BusinessTarget,
    signal: AbortSignal,
    guardPrerequisite = false,
  ) {
    if (!this.allowsTarget(principal, target)) return false;
    const task = this.tasks.get(principal);
    if (!task || (guardPrerequisite && task.audit.mode === "instructed")) return true;
    return bounded((s) => task.allows(target, s), signal);
  }
  async verifyEnterpriseProviderTest(
    actor: Principal,
    tenantId: string,
    policy: TenantSSOPolicy,
    signal: AbortSignal,
  ) {
    if (!this.owns(actor)) throw new HeimdallError("unauthenticated");
    const scope = {
      ...policy,
      productId: this.productId,
      environment: this.environment,
      clientId: actor.clientId ?? this.clientId,
      issuer: actor.issuer,
      subject: actor.subject,
      tenantId,
    };
    await this.verifier.checkCurrent(actor, signal, tenantId);
    checkCancellation(signal);
    validateEnterpriseEvidence(
      this.enterprise.get(actor) ?? null,
      scope,
      this.now(),
      Math.min(scope.maxAgeMs, 300000),
    );
  }

  private async permitsTenant(actor: Principal, tenantId: string, signal: AbortSignal) {
    if (!this.tenantSSO) return true;
    let policy: TenantSSOPolicy | null;
    try {
      policy = await this.tenantSSO(tenantId, signal);
    } catch {
      checkCancellation(signal);
      throw new HeimdallError("unavailable");
    }
    checkCancellation(signal);
    if (policy === null) return true;
    if (
      !policy ||
      ![policy.organizationId, policy.providerId, policy.policyVersion].every(
        (v) => typeof v === "string" && v.length > 0 && v.isWellFormed() && [...v].length <= 128,
      ) ||
      (policy.protocol !== "saml" && policy.protocol !== "oidc") ||
      !Number.isSafeInteger(policy.maxAgeMs) ||
      policy.maxAgeMs <= 0
    )
      throw new HeimdallError("unavailable");
    try {
      validateEnterpriseEvidence(
        this.enterprise.get(actor) ?? null,
        {
          ...policy,
          productId: this.productId,
          environment: this.environment,
          clientId: actor.clientId ?? this.clientId,
          issuer: actor.issuer,
          subject: actor.subject,
          tenantId,
        },
        this.now(),
        policy.maxAgeMs,
      );
      return true;
    } catch (error) {
      if (known(error).code === "unauthenticated") return false;
      throw new HeimdallError("unavailable");
    }
  }
  snapshotEffect(
    principal: Principal,
    workspaceId: string,
    source: SnapshotSource,
    requested: readonly string[] | undefined,
    signal: AbortSignal,
  ) {
    return Effect.gen({ self: this }, function* () {
      const actions = yield* domainSync(() => snapshotActions(source.permissions, requested));
      let decisions: PermissionDecision[] | undefined;
      const allowed = yield* this.checkPermissionEffect(
        principal,
        workspaceId,
        requested === undefined ? "permissions.list" : "permissions.check",
        source.modelId,
        source.manifestVersion,
        (operation, parent) =>
          domainPromise(async () => {
            const task = this.tasks.get(principal);
            decisions = await auditedSnapshot(
              {
                source,
                actions,
                parent,
                workspaceId,
                productId: this.productId,
                environment: this.environment,
                policyVersion: this.policyVersion,
                actor: this.auditActor(principal),
                user: encodeIdentity(principal.issuer, principal.subject),
                append: this.append,
                ...(this.appendBatch ? { appendBatch: this.appendBatch } : {}),
                now: this.now,
                allowedByClient: (action) =>
                  !this.clients ||
                  !!this.clients.rule(
                    principal.clientId!,
                    action,
                    undefined,
                    principal.grantedScopes,
                  ),
                ...(task
                  ? {
                      task: (action: string, s: AbortSignal) =>
                        task.allows({ permission: action }, s),
                    }
                  : {}),
              },
              operation,
            );
            return true;
          }),
        signal,
        undefined,
        undefined,
        false,
        "composite",
      );
      if (!allowed || !decisions) return yield* Effect.fail(new HeimdallError("forbidden"));
      return decisions;
    });
  }
  checkPermission(
    principal: Principal,
    tenantId: string | null,
    permission: string,
    modelId: string,
    manifestVersion: number,
    evaluate: (signal: AbortSignal, decisionId: string) => Promise<boolean>,
    signal: AbortSignal,
    parentDecisionId?: string,
    resourceTarget?: { type: string; id: string },
    operatorImport = false,
    business?: BusinessTarget | "composite",
  ) {
    return Effect.runPromise(
      this.checkPermissionEffect(
        principal,
        tenantId,
        permission,
        modelId,
        manifestVersion,
        (operation, id) =>
          providerPromise(() => bounded((s) => evaluate(s, id), operation), operation),
        signal,
        parentDecisionId,
        resourceTarget,
        operatorImport,
        business,
      ),
    );
  }

  checkPermissionEffect(
    principal: Principal,
    tenantId: string | null,
    permission: string,
    modelId: string,
    manifestVersion: number,
    evaluate: (signal: AbortSignal, decisionId: string) => Effect.Effect<boolean, HeimdallError>,
    signal: AbortSignal,
    parentDecisionId?: string,
    resourceTarget?: { type: string; id: string },
    operatorImport = false,
    business?: BusinessTarget | "composite",
  ): Effect.Effect<boolean, HeimdallError> {
    return Effect.gen({ self: this }, function* () {
      if (!this.ownsDecision(principal))
        return yield* Effect.fail(new HeimdallError("unauthenticated"));
      const grant = this.oauth.get(principal);
      const task = this.tasks.get(principal);
      const at = this.now();
      const decision = new AuditedDecision(
        this.productId,
        this.environment,
        this.append,
        validateAuditShape,
        this.now,
      );
      const allowed = yield* decision.runEffect(
        {
          schemaVersion: 1,
          eventId: "pending",
          eventType: "heimdall.authorization.requested",
          eventVersion: 1,
          occurredAt: at,
          recordedAt: at,
          productId: this.productId,
          environment: this.environment,
          tenantId: tenantId ?? task?.audit.workspaceId ?? null,
          actor: this.auditActor(principal),
          target:
            resourceTarget ??
            (tenantId === null
              ? { type: "product", id: this.productId }
              : { type: "workspace", id: tenantId }),
          action: permission,
          permission,
          outcome: "requested",
          requestId: randomUUID(),
          source: "sdk",
          sdkVersion,
          attributes: {},
          decisionId: "pending",
          ...(parentDecisionId ? { parentDecisionId } : {}),
          modelId,
          manifestVersion,
          policyVersion: this.policyVersion,
        },
        (operation, decisionId) =>
          Effect.gen({ self: this }, function* () {
            if (grant) {
              if (
                grant.context.workspaceId !== tenantId ||
                !business ||
                business === "composite" ||
                business.resourceType !== undefined
              )
                return false;
              const scope = grant.permissions.get(business.permission);
              if (!scope || !grant.context.grantedScopes.includes(scope)) return false;
            }
            if (task && (!business || !tenantId || task.audit.workspaceId !== tenantId))
              return false;
            if (
              task &&
              business &&
              business !== "composite" &&
              !this.clients?.rule(task.audit.clientId, business.permission, business.resourceType)
            )
              return false;
            if (this.clients && !task) {
              const id = principal.clientId;
              if (
                !id ||
                principal.kind !== "human" ||
                !this.clients.accepts(id, "human", "independent")
              )
                return false;
              if (
                business !== "composite" &&
                !(business
                  ? this.clients.rule(
                      id,
                      business.permission,
                      business.resourceType,
                      principal.grantedScopes,
                    )
                  : this.clients.control(id, permission))
              )
                return false;
            }
            yield* domainPromise(() => this.verifier.checkCurrent(principal, operation, tenantId));
            if (
              !task &&
              !operatorImport &&
              tenantId !== null &&
              !(yield* domainPromise(() =>
                bounded((s) => this.permitsTenant(principal, tenantId, s), operation),
              ))
            )
              return false;
            if (task && business && business !== "composite")
              return yield* domainPromise(() =>
                bounded((s) => task.allows(business, s), operation),
              );
            return yield* evaluate(operation, decisionId);
          }),
        signal,
      );
      if (allowed)
        yield* domainPromise(() => this.verifier.checkCurrent(principal, signal, tenantId, true));
      return allowed;
    });
  }

  // Internal boundary. The deployment supplies read-only policy and the trusted port.
  async runMaintenance(
    raw: string,
    request: MaintenanceRequest,
    policy: (scope: MaintenanceContext, signal: AbortSignal) => Promise<boolean>,
    apply: (
      scope: MaintenanceContext,
      signal?: AbortSignal,
    ) => ReturnType<Parameters<typeof commitAuditEvent>[1]>,
    signal?: AbortSignal,
  ) {
    if (typeof apply !== "function") throw new HeimdallError("invalid_argument");
    return this.runOperatorAction(
      raw,
      request,
      "audit_event",
      policy,
      (scope) => apply(scope, signal),
      signal,
    );
  }

  private async runOperatorAction<T>(
    raw: string,
    request: MaintenanceRequest,
    targetType: string,
    policy: (scope: MaintenanceContext, signal: AbortSignal) => Promise<boolean>,
    apply: (scope: MaintenanceContext, checkCurrent: () => Promise<void>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!request) throw new HeimdallError("invalid_argument");
    const { tenantId, action, targetEventId, operationId, modelId, manifestVersion } = request;
    const r = { tenantId, action, targetEventId, operationId, modelId, manifestVersion };
    const token = (v: unknown) =>
      typeof v === "string" && /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(v);
    if (
      maintenanceTargetType(r.action) !== targetType ||
      (r.tenantId !== null && !token(r.tenantId)) ||
      ![r.targetEventId, r.operationId, r.modelId].every(token) ||
      !Number.isInteger(r.manifestVersion) ||
      r.manifestVersion < 1 ||
      r.manifestVersion > 2147483647 ||
      typeof policy !== "function" ||
      typeof apply !== "function"
    )
      throw new HeimdallError("invalid_argument");
    if (signal) checkCancellation(signal);
    const principal = await this.verify(raw, "bearer", signal);
    const actor = Object.freeze({ issuer: principal.issuer, subject: principal.subject });
    const scope = Object.freeze({
      ...r,
      productId: this.productId,
      environment: this.environment,
      policyVersion: this.policyVersion,
      actor,
    });
    const at = this.now();
    const decision = new AuditedDecision(
      this.productId,
      this.environment,
      this.append,
      validateAuditShape,
      this.now,
    );
    const allowed = await decision.run(
      {
        schemaVersion: 1,
        eventId: "pending",
        eventType: "heimdall.authorization.requested",
        eventVersion: 1,
        occurredAt: at,
        recordedAt: at,
        productId: this.productId,
        environment: this.environment,
        tenantId: r.tenantId,
        actor: { kind: "user", ...actor },
        target: { type: targetType, id: r.targetEventId },
        action: r.action,
        permission: r.action,
        outcome: "requested",
        requestId: r.operationId,
        source: "sdk",
        sdkVersion,
        attributes: {},
        decisionId: "pending",
        operationId: r.operationId,
        modelId: r.modelId,
        manifestVersion: r.manifestVersion,
        policyVersion: this.policyVersion,
      },
      (signal) =>
        this.clients && !this.clients.control(principal.clientId ?? "", r.action)
          ? Promise.resolve(false)
          : policy(scope, signal),
      signal,
    );
    if (!allowed) throw new HeimdallError("forbidden");
    const checkCurrent = async () => {
      if (signal) checkCancellation(signal);
      await this.verifier.checkCurrent(principal, signal, scope.tenantId);
      if (signal) checkCancellation(signal);
    };
    await checkCurrent();
    return apply(scope, checkCurrent);
  }

  async runManagedExport(
    raw: string,
    request: {
      kind: "workspaces" | "operations";
      workspaceId: string | null;
      after: string | null;
      limit: number;
      operationId: string;
    },
    modelId: string,
    manifestVersion: number,
    policy: (scope: MaintenanceContext, signal: AbortSignal) => Promise<boolean>,
    scan: ManagedExportScan,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!request) throw new HeimdallError("invalid_argument");
    const { kind, workspaceId, after, limit, operationId } = request;
    if (
      !["workspaces", "operations"].includes(kind) ||
      (kind === "operations" && workspaceId === null) ||
      (after !== null &&
        (typeof after !== "string" || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(after))) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      typeof scan !== "function"
    )
      throw new HeimdallError("invalid_argument");
    const target = workspaceId ?? "inventory";
    return this.runOperatorAction(
      raw,
      {
        tenantId: workspaceId,
        action: "managed.export." + kind,
        targetEventId: target,
        operationId,
        modelId,
        manifestVersion,
      },
      "managed_export",
      policy,
      async (scope, checkCurrent) => {
        const started = this.now();
        const readSignal = AbortSignal.any([
          AbortSignal.timeout(5000),
          ...(signal ? [signal] : []),
        ]);
        let page = "";
        let failure: HeimdallError | undefined;
        try {
          page = await bounded(
            (readSignal) => scan(kind, workspaceId, after, limit, readSignal),
            readSignal,
          );
          checkCancellation(readSignal);
          const header = JSON.parse(page);
          if (
            header?.schemaVersion !== 1 ||
            header.productId !== scope.productId ||
            header.environment !== scope.environment ||
            header.kind !== kind ||
            header.workspaceId !== workspaceId
          )
            throw new HeimdallError("unavailable");
        } catch (error) {
          failure = known(error);
        }
        await commitAuditEvent(
          {
            schemaVersion: 1,
            eventId: randomUUID(),
            eventType: "heimdall.export.completed",
            eventVersion: 1,
            occurredAt: started,
            recordedAt: Math.max(started, this.now()),
            productId: scope.productId,
            environment: scope.environment,
            tenantId: scope.tenantId,
            actor: { kind: "user", ...scope.actor },
            target: { type: "managed_export", id: target },
            action: scope.action,
            outcome: failure ? "failed" : "succeeded",
            requestId: operationId,
            operationId,
            policyVersion: scope.policyVersion,
            source: "sdk",
            sdkVersion,
            attributes: {},
            ...(failure ? { reasonCode: failure.code } : {}),
          },
          this.append,
          validateAuditShape,
        );
        if (failure) throw failure;
        await checkCurrent();
        return page;
      },
      signal,
    );
  }

  async runManagedInventory(
    raw: string,
    request: Parameters<AuditedAuthentication["runManagedExport"]>[1],
    modelId: string,
    manifestVersion: number,
    policy: Parameters<AuditedAuthentication["runManagedExport"]>[4],
    snapshot: (
      read: (scan: ManagedExportScan) => Promise<string>,
      signal: AbortSignal,
    ) => Promise<string>,
    signal?: AbortSignal,
  ): Promise<string> {
    if (request?.after !== null || typeof snapshot !== "function")
      throw new HeimdallError("invalid_argument");
    return this.runManagedExport(
      raw,
      request,
      modelId,
      manifestVersion,
      policy,
      (kind, workspaceId, _after, limit, signal) =>
        snapshot(async (scan) => {
          const items: unknown[] = [];
          let after: string | null = null;
          let size = 0;
          for (let index = 0; index < 100; index++) {
            const page = await scan(kind, workspaceId, after, limit, signal);
            size += Buffer.byteLength(page);
            if (size > 4 * 1024 * 1024) throw new HeimdallError("unavailable");
            const envelope = JSON.parse(page);
            if (
              envelope?.schemaVersion !== 1 ||
              envelope.productId !== this.productId ||
              envelope.environment !== this.environment ||
              envelope.kind !== kind ||
              envelope.workspaceId !== workspaceId ||
              !Array.isArray(envelope.items) ||
              envelope.items.length > limit
            )
              throw new HeimdallError("unavailable");
            items.push(...envelope.items);
            const next: unknown = envelope.nextId;
            if (next === null)
              return JSON.stringify({
                schemaVersion: 1,
                productId: this.productId,
                environment: this.environment,
                kind,
                workspaceId,
                items,
                nextId: null,
              });
            if (
              typeof next !== "string" ||
              !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(next) ||
              (after !== null && next <= after) ||
              envelope.items.length !== limit
            )
              throw new HeimdallError("unavailable");
            after = next;
          }
          throw new HeimdallError("unavailable");
        }, signal),
      signal,
    );
  }

  verifyMembershipOperator(raw: string, signal: AbortSignal) {
    return Effect.runPromise(this.verifyIdentity(raw, "operator:membership_import", signal, true));
  }

  verify(
    raw: string,
    context: string,
    caller?: AbortSignal,
  ): Promise<Principal & { kind: "human" }> {
    return Effect.runPromise(this.verifyEffect(raw, context, caller));
  }

  verifyEffect(
    raw: string,
    context: string,
    caller?: AbortSignal,
  ): Effect.Effect<Principal & { kind: "human" }, HeimdallError> {
    return this.authenticateEffect(raw, this.clientId, false, caller, context);
  }

  authenticateEffect(
    raw: string,
    clientId: string,
    activity: boolean,
    caller?: AbortSignal,
    context?: string,
  ): Effect.Effect<Principal & { kind: "human" }, HeimdallError> {
    if (context === undefined && !this.resolveBinding)
      return Effect.fail(new HeimdallError("invalid_argument"));
    return Effect.flatMap(
      this.verifyIdentity(raw, context ?? "bearer", caller, false, clientId, activity),
      (principal) =>
        principal.kind === "human"
          ? Effect.succeed(principal as Principal & { kind: "human" })
          : Effect.fail(new HeimdallError("unauthenticated")),
    );
  }

  private verifyIdentity(
    raw: string,
    context: string,
    caller?: AbortSignal,
    operator = false,
    clientId = this.clientId,
    activity = false,
    resolveActor?: (s: AbortSignal) => Promise<Principal>,
  ): Effect.Effect<Principal, HeimdallError> {
    return Effect.gen({ self: this }, function* () {
      const operation = AbortSignal.any([AbortSignal.timeout(5000), ...(caller ? [caller] : [])]);
      const verified = yield* Effect.exit(
        domainPromise(() =>
          bounded(
            (signal) =>
              resolveActor
                ? resolveActor(signal)
                : this.resolveBinding
                  ? this.resolveSession(raw, clientId, activity, signal)
                  : this.verifier.verify(raw, context, signal, operator),
            operation,
          ),
        ).pipe(Effect.tap(() => domainSync(() => checkCancellation(operation)))),
      );
      const failure = Exit.isFailure(verified) ? failureForAudit(verified.cause) : undefined;
      const principal = Exit.isSuccess(verified) ? verified.value : undefined;
      const outcome = failure
        ? failure.code === "cancelled"
          ? "cancelled"
          : failure.code === "invalid_argument"
            ? "invalid"
            : ["unauthenticated", "forbidden"].includes(failure.code)
              ? "deny"
              : "unavailable"
        : "succeeded";
      const recordedAt = this.now();
      const event = {
        schemaVersion: 1,
        eventId: randomUUID(),
        eventType: "heimdall.authentication.completed",
        eventVersion: 1,
        occurredAt: recordedAt,
        recordedAt,
        productId: this.productId,
        environment: this.environment,
        tenantId: principal
          ? (this.tasks.get(principal)?.audit.workspaceId ??
            this.oauth.get(principal)?.context.workspaceId ??
            null)
          : null,
        actor: principal ? this.auditActor(principal) : { kind: "unknown" },
        target: { type: "product", id: this.productId },
        action: "authenticate",
        outcome,
        requestId: randomUUID(),
        source: "sdk",
        sdkVersion,
        policyVersion: this.policyVersion,
        attributes: {},
        ...(failure ? { reasonCode: failure.code } : {}),
      };
      const committed = yield* Effect.exit(
        domainPromise(() => commitAuditEvent(event, this.append, validateAuditShape)),
      );
      if (Exit.isFailure(committed) && Exit.isFailure(verified) && Cause.hasDies(verified.cause))
        return yield* Effect.failCause(Cause.combine(verified.cause, committed.cause));
      yield* committed;
      const actor = yield* verified;
      const released = yield* Effect.exit(
        domainSync(() => {
          checkCancellation(operation);
          const releasedAt = this.now();
          if (releasedAt >= actor.expiresAt) throw new HeimdallError("unauthenticated");
          if (
            releasedAt < actor.identityValidatedAt ||
            releasedAt - actor.identityValidatedAt >= this.releaseWindow
          )
            throw new HeimdallError("unavailable");
        }),
      );
      if (Exit.isFailure(released)) {
        const rejected = failureForAudit(released.cause);
        const at = Math.max(event.recordedAt, this.now());
        const rejectedCommit = yield* Effect.exit(
          domainPromise(() =>
            commitAuditEvent(
              {
                ...event,
                eventId: randomUUID(),
                occurredAt: at,
                recordedAt: at,
                outcome:
                  rejected.code === "cancelled"
                    ? "cancelled"
                    : rejected.code === "unauthenticated"
                      ? "deny"
                      : "unavailable",
                reasonCode: rejected.code,
              },
              this.append,
              validateAuditShape,
            ),
          ),
        );
        if (Exit.isFailure(rejectedCommit) && Cause.hasDies(released.cause))
          return yield* Effect.failCause(Cause.combine(released.cause, rejectedCommit.cause));
        yield* rejectedCommit;
        return yield* Effect.failCause(released.cause);
      }
      return actor;
    });
  }
}
