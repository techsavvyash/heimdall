import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PostgresBindings, type BindingScope } from "../binding.js";
import { validClientId } from "../endpoints.js";
import { checkCancellation, HeimdallError } from "../errors.js";
import { decodeIdentity } from "../identity-encoding.js";
import {
  deviceLabel,
  enterprise,
  familyId,
  makeCursor,
  openTokens,
  readCursor,
  sealTokens,
  sha256,
  subjectPrincipal,
  tokens,
} from "./codec.js";
import {
  denied,
  unavailable,
  invalid,
  millis,
  identifier,
  dependency,
  copyPolicies,
  resolveWorkspace,
} from "./policy.js";
import { applySession } from "./postgres.js";
import { captureSuccessor, runRefreshCleanup } from "./cleanup.js";
import type {
  Actor,
  ClientLimits,
  Deployment,
  Execution,
  Family,
  Issue,
  Issued,
  LiveAccess,
  ManagementRequest,
  Options,
  Page,
  PageQuery,
  ProviderEvidence,
  ProviderCleanupStatus,
  Receipt,
  SessionInfo,
  Use,
  Used,
  WorkspacePolicy,
} from "./types.js";

type Fields = Record<string, unknown>;
const forbidden = () => new HeimdallError("forbidden");

export class SessionRuntime {
  readonly #deployment: Deployment;
  readonly #options: Options;
  readonly #clients: ReadonlyMap<string, ClientLimits>;
  readonly #agentClients: ReadonlySet<string>;
  readonly #workspace: WorkspacePolicy | undefined;

  constructor(
    private readonly pool: Pool,
    deployment: Deployment,
    options: Options,
  ) {
    if (
      !pool ||
      !deployment ||
      !options?.cipher ||
      typeof options.verifyAccess !== "function" ||
      typeof options.exchangeRefresh !== "function" ||
      (options.authorizeManagement !== undefined &&
        typeof options.authorizeManagement !== "function")
    )
      throw invalid();
    const { productId, environment, issuer, audience } = deployment;
    this.#deployment = Object.freeze({ productId, environment, issuer, audience });
    const { clients, agentClients, workspace } = copyPolicies(options);
    for (const clientId of new Set([...clients.keys(), ...agentClients]))
      new PostgresBindings(pool, { ...this.#deployment, clientId });
    this.#options = Object.freeze({
      clients: options.clients,
      cipher: options.cipher,
      verifyAccess: options.verifyAccess.bind(options),
      ...(options.checkSession ? { checkSession: options.checkSession.bind(options) } : {}),
      exchangeRefresh: options.exchangeRefresh.bind(options),
      ...(options.revokeRefresh ? { revokeRefresh: options.revokeRefresh.bind(options) } : {}),
      ...(options.authorizeManagement
        ? { authorizeManagement: options.authorizeManagement.bind(options) }
        : {}),
    });
    this.#clients = clients;
    this.#agentClients = agentClients;
    this.#workspace = workspace;
  }

  #scope(clientId: string): BindingScope {
    if (!this.#clients.has(clientId)) throw invalid();
    return Object.freeze({ ...this.#deployment, clientId });
  }

  async #fields(scope: BindingScope, workspaceId: string | undefined, signal: AbortSignal) {
    return {
      ...this.#clients.get(scope.clientId)!,
      workspaceId,
      rule: await resolveWorkspace(this.#workspace, scope, workspaceId, signal),
    };
  }

  async #bound<T>(
    scope: BindingScope,
    signal: AbortSignal,
    fields: (projection: Fields) => Fields,
    call: (bindings: PostgresBindings) => Promise<T>,
  ) {
    let row: Fields | undefined;
    const bindings = new PostgresBindings(this.pool, scope, async (projection) => {
      row = await applySession(this.pool, projection, fields(projection), signal);
      return row;
    });
    const value = await call(bindings);
    if (!row) throw unavailable();
    return { value, row };
  }

  async #live(
    scope: BindingScope,
    accessToken: string,
    subject: string,
    kind: ProviderEvidence["kind"],
    signal: AbortSignal,
  ): Promise<LiveAccess> {
    const live = await dependency(signal, (inner) =>
      this.#options.verifyAccess(scope, accessToken, inner),
    );
    if (
      !live ||
      live.active !== true ||
      live.issuer !== scope.issuer ||
      live.subject !== subject ||
      live.clientId !== (kind === "human" ? scope.clientId : subject) ||
      !Array.isArray(live.audience) ||
      !live.audience.includes(scope.audience) ||
      !live.audience.every((value) => typeof value === "string" && value.length > 0) ||
      !millis(live.expiresAt) ||
      live.expiresAt <= Date.now()
    )
      throw denied();
    const principal = live.principal;
    if (
      principal &&
      (principal.issuer !== scope.issuer ||
        principal.subject !== subject ||
        principal.productId !== scope.productId ||
        principal.environment !== scope.environment ||
        principal.kind !== kind ||
        !millis(principal.expiresAt) ||
        principal.expiresAt <= Date.now())
    )
      throw denied();
    return live;
  }

  // A signed successor token alone cannot establish that the original
  // ZITADEL session is still active. Keep the provider read outside SQL.
  async #checkOrigin(
    stored: ReturnType<typeof openTokens>,
    signal: AbortSignal,
    family?: Pick<Family, "familyId" | "principal">,
  ) {
    const check = this.#options.checkSession;
    if (!check) return;
    const {
      providerSessionId: id,
      providerVerifiedAt: at,
      providerSubject: subject,
      enterpriseEvidence: sso,
    } = stored;
    if (
      !identifier(id) ||
      !millis(at) ||
      (sso && (sso.providerSessionId !== id || sso.verifiedAt !== at))
    )
      throw denied();
    try {
      await dependency(signal, (s) => check(id, subject, at, sso !== undefined, s));
    } catch (error) {
      // A positive observation that the provider ended this exact session
      // is terminal, including when it arrives during a refresh reservation.
      if (family && error instanceof HeimdallError && error.code === "unauthenticated") {
        await this.revoke(
          { principal: family.principal },
          family.familyId,
          randomUUID(),
          AbortSignal.timeout(5000),
        );
      }
      throw error;
    }
  }

  async begin(clientId: string, signal: AbortSignal, execution?: Execution) {
    checkCancellation(signal);
    return new PostgresBindings(this.pool, this.#scope(clientId)).begin(signal, execution);
  }

  async issue(clientId: string, input: Issue, signal: AbortSignal): Promise<Issued> {
    checkCancellation(signal);
    const scope = this.#scope(clientId);
    if (!input || !input.evidence || !["human", "machine"].includes(input.evidence.kind))
      throw denied();
    const proof = input.evidence;
    const supplied = tokens(input.tokens);
    const policy = await this.#fields(scope, input.workspaceId, signal);
    const label = deviceLabel(input.deviceLabel);
    const sso = enterprise(scope, proof.subject, input.workspaceId, input.enterpriseEvidence);
    const authenticatedAt = input.authenticatedAt ?? sso?.authTime;
    if (authenticatedAt !== undefined && (!millis(authenticatedAt) || authenticatedAt > Date.now()))
      throw denied();
    if (proof.kind === "machine" && (supplied.refreshToken || sso || authenticatedAt !== undefined))
      throw denied();
    const live = await this.#live(scope, supplied.accessToken, proof.subject, proof.kind, signal);
    const evidence = { ...proof, expiresAt: Math.min(live.expiresAt, proof.expiresAt) };
    const stored = {
      ...supplied,
      providerSubject: proof.subject,
      enterpriseEvidence: sso,
      providerSessionId: input.providerSessionId,
      providerVerifiedAt: input.providerVerifiedAt,
    };
    if (proof.kind === "human") await this.#checkOrigin(stored, signal);
    const { value } = await this.#bound(
      scope,
      signal,
      (request) => ({
        ...policy,
        op: "issue",
        deviceLabel: label,
        authenticatedAt,
        envelope: sealTokens(this.#options.cipher, scope, String(request.familyId), 1, stored),
      }),
      (bindings) =>
        bindings.issue(
          {
            flow: input.flow,
            evidence,
            expiresAt: Date.now() + policy.absoluteMs,
            ...(supplied.refreshToken === undefined
              ? {}
              : { refreshDigest: sha256(supplied.refreshToken) }),
            ...(input.credentialId === undefined ? {} : { credentialId: input.credentialId }),
            ...(input.executionId === undefined ? {} : { executionId: input.executionId }),
          },
          signal,
        ),
    );
    return value;
  }

  // Keep the provider call outside any database transaction. The second
  // lookup rechecks epoch, policy and exact token revision before accepting it.
  async use(clientId: string, input: Use, signal: AbortSignal): Promise<Used> {
    checkCancellation(signal);
    const scope = this.#scope(clientId);
    const publish = await this.#fields(scope, input.workspaceId, signal);
    const inspected = await this.#bound(
      scope,
      signal,
      () => ({ ...publish, op: "inspect" }),
      (bindings) => bindings.verify(input, signal),
    );
    const family = inspected.value;
    const stored = openTokens(
      this.#options.cipher,
      scope,
      family.familyId,
      family.revision,
      inspected.row.envelope,
    );
    if (
      family.kind === "human" &&
      family.principal !== subjectPrincipal(scope, stored.providerSubject)
    )
      throw unavailable();
    if (family.kind === "human") await this.#checkOrigin(stored, signal, family);
    const live = await this.#live(
      scope,
      stored.accessToken,
      stored.providerSubject,
      family.kind === "human" ? "human" : "machine",
      signal,
    );
    const checked = await this.#check(scope, input, signal, family.revision, live.expiresAt);
    return {
      family: checked,
      // Sign-in verified the ID token auth_time against this exact session's
      // verifiedAt at second precision. Refresh preserves the original proof.
      ...(this.#options.checkSession && stored.providerVerifiedAt && family.kind === "human"
        ? { authenticatedAt: Math.floor(stored.providerVerifiedAt / 1000) * 1000 }
        : {}),
      live,
      enterpriseEvidence: stored.enterpriseEvidence,
    };
  }

  async check(clientId: string, input: Use, signal: AbortSignal): Promise<Family> {
    checkCancellation(signal);
    return this.#check(this.#scope(clientId), input, signal);
  }

  async #check(
    scope: BindingScope,
    input: Use,
    signal: AbortSignal,
    expectedRevision?: number,
    expectedAccessUntil?: number,
  ): Promise<Family> {
    const policy = await this.#fields(scope, input.workspaceId, signal);
    if (input.activity !== undefined && typeof input.activity !== "boolean") throw invalid();
    const { value } = await this.#bound(
      scope,
      signal,
      () => ({
        ...policy,
        op: "check",
        activity: input.activity,
        expectedRevision,
        expectedAccessUntil,
      }),
      (bindings) => bindings.verify(input, signal),
    );
    return value;
  }

  async refresh(clientId: string, input: Use, signal: AbortSignal): Promise<Family> {
    checkCancellation(signal);
    const scope = this.#scope(clientId);
    if (input.credentialId !== undefined || input.executionId !== undefined) throw denied();
    const policy = await this.#fields(scope, input.workspaceId, signal);
    const reserved = await this.#bound(
      scope,
      signal,
      () => ({ ...policy, op: "reserve" }),
      (bindings) => bindings.reserve(input.handle, signal),
    );
    const { familyId: id, revision, attempt, principal } = reserved.value;
    const previous = openTokens(this.#options.cipher, scope, id, revision, reserved.row.envelope);
    if (!previous.refreshToken || principal !== subjectPrincipal(scope, previous.providerSubject))
      throw unavailable();
    await this.#checkOrigin(previous, signal, reserved.value);
    const predecessor = previous.refreshToken;
    const predecessorDigest = sha256(predecessor);
    let captured: string | undefined;
    // Any possible exchange consumes the attempt. A failed/lost response
    // keeps this family closed, since reusing the predecessor may be unsafe.
    const exchanged = await dependency(signal, (inner) =>
      this.#options.exchangeRefresh(scope, predecessor, inner, async (replacement) => {
        if (!this.#options.revokeRefresh) return;
        const returned = tokens(replacement);
        if (!returned.refreshToken || returned.refreshToken === predecessor) throw denied();
        const digest = sha256(returned.refreshToken);
        const envelope = sealTokens(this.#options.cipher, scope, id, revision + 1, {
          ...previous,
          ...returned,
        });
        await captureSuccessor(
          this.pool,
          scope,
          { familyId: id, revision, attempt, predecessor: predecessorDigest },
          digest,
          envelope,
          inner,
        );
        captured = digest;
      }),
    );
    if (
      !exchanged?.evidence ||
      exchanged.evidence.kind !== "human" ||
      exchanged.evidence.subject !== previous.providerSubject ||
      exchanged.evidence.proofId !== predecessorDigest
    )
      throw denied();
    const supplied = tokens(exchanged.tokens);
    if (!supplied.refreshToken || supplied.refreshToken === predecessor) throw denied();
    if (this.#options.revokeRefresh && captured !== sha256(supplied.refreshToken))
      throw unavailable();
    const live = await this.#live(
      scope,
      supplied.accessToken,
      previous.providerSubject,
      "human",
      signal,
    );
    const evidence = {
      ...exchanged.evidence,
      expiresAt: Math.min(exchanged.evidence.expiresAt, live.expiresAt),
    };
    await this.#checkOrigin(previous, signal, reserved.value);
    const nextPolicy = await this.#fields(scope, input.workspaceId, signal);
    const { value } = await this.#bound(
      scope,
      signal,
      () => ({
        ...nextPolicy,
        op: "finish",
        expectedRevision: revision,
        envelope: sealTokens(this.#options.cipher, scope, id, revision + 1, {
          ...supplied,
          providerSubject: previous.providerSubject,
          providerSessionId: previous.providerSessionId,
          providerVerifiedAt: previous.providerVerifiedAt,
          enterpriseEvidence: previous.enterpriseEvidence,
        }),
      }),
      (bindings) =>
        bindings.finish(
          {
            handle: input.handle,
            attempt,
            evidence,
            refreshDigest: sha256(supplied.refreshToken!),
          },
          signal,
        ),
    );
    return value;
  }

  #actor(input: Actor) {
    if (!input || typeof input.principal !== "string") throw denied();
    const actor = input.principal;
    if (actor.startsWith("user:")) {
      try {
        const decoded = decodeIdentity(actor);
        if (decoded.issuer === this.#deployment.issuer && !decoded.subject.includes("\0"))
          return Object.freeze({ principal: actor });
      } catch {
        throw denied();
      }
      throw denied();
    }
    if (!identifier(actor)) throw denied();
    return Object.freeze({ principal: actor });
  }

  #management(fields: Fields, signal: AbortSignal) {
    return applySession(
      this.pool,
      { ...this.#deployment, clientId: "sessions-management", version: 1 },
      fields,
      signal,
    );
  }

  async #admin(actor: Actor, request: ManagementRequest, signal: AbortSignal) {
    const authorize = this.#options.authorizeManagement;
    return (
      authorize !== undefined &&
      (await dependency(signal, (inner) => authorize(this.#deployment, actor, request, inner))) ===
        true
    );
  }

  #selector(request: ManagementRequest): {
    selector: "human" | "family" | "client";
    target: string;
  } {
    const { action, target } = request;
    switch (action) {
      case "list":
      case "revokeAll":
        return { selector: "human", target: subjectPrincipal(this.#deployment, target) };
      case "revoke":
        if (!familyId(target)) throw invalid();
        return { selector: "family", target };
      case "revokeByClient":
        if (
          !validClientId(target) ||
          (!this.#clients.has(target) && !this.#agentClients.has(target))
        )
          throw invalid();
        return { selector: "client", target };
      case "retryProviderCleanup":
        if (!validClientId(target) || !this.#clients.has(target)) throw invalid();
        return { selector: "client", target };
      default:
        throw invalid();
    }
  }

  async canManage(actor: Actor, request: ManagementRequest, signal: AbortSignal) {
    checkCancellation(signal);
    const who = this.#actor(actor);
    const { selector, target } = this.#selector(request);
    if (selector === "human" && target === who.principal) return true;
    if (selector === "family" && who.principal.startsWith("user:")) {
      const row = await this.#management({ op: "owns", actor: who.principal, target }, signal);
      if (typeof row.owns !== "boolean") throw unavailable();
      if (row.owns) return true;
    }
    return this.#admin(who, request, signal);
  }

  async list(actor: Actor, subject: string, query: PageQuery, signal: AbortSignal): Promise<Page> {
    checkCancellation(signal);
    const who = this.#actor(actor);
    const request = { action: "list" as const, target: subject };
    const { target } = this.#selector(request);
    const limit = query?.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid();
    if (target !== who.principal && !(await this.#admin(who, request, signal))) throw forbidden();
    const { at, id } = readCursor(
      this.#options.cipher,
      this.#deployment,
      who.principal,
      target,
      query?.cursor,
    );
    const row = await this.#management(
      {
        op: "list",
        actor: who.principal,
        target,
        limit,
        afterTime: at,
        afterId: id,
      },
      signal,
    );
    if (!Array.isArray(row.sessions) || row.sessions.length > limit + 1) throw unavailable();
    const result = row.sessions.map(readSession);
    const sessions = result.slice(0, limit);
    const last = sessions.at(-1);
    return {
      sessions,
      nextCursor:
        result.length > limit && last
          ? makeCursor(
              this.#options.cipher,
              this.#deployment,
              who.principal,
              target,
              last.createdAt,
              last.sessionId,
            )
          : undefined,
    };
  }

  async revoke(actor: Actor, target: string, operationId: string, signal: AbortSignal) {
    return this.#revoke(actor, { action: "revoke", target }, operationId, signal);
  }

  async revokeAll(actor: Actor, target: string, operationId: string, signal: AbortSignal) {
    return this.#revoke(actor, { action: "revokeAll", target }, operationId, signal);
  }

  async revokeByClient(actor: Actor, target: string, operationId: string, signal: AbortSignal) {
    return this.#revoke(actor, { action: "revokeByClient", target }, operationId, signal);
  }

  async cleanupOperation(operationId: string, signal: AbortSignal): Promise<ProviderCleanupStatus> {
    return this.#cleanupCommitted([...this.#clients.keys()], operationId, signal);
  }

  async cleanupClientOperation(
    clientId: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<ProviderCleanupStatus> {
    if (this.#clients.has(clientId)) return this.#cleanupCommitted([clientId], operationId, signal);
    return this.#agentClients.has(clientId) ? "confirmed" : "pending";
  }

  async #cleanupCommitted(
    clientIds: readonly string[],
    operationId: string,
    signal: AbortSignal,
  ): Promise<ProviderCleanupStatus> {
    try {
      return await this.#cleanup(clientIds, operationId, signal);
    } catch {
      // The local receipt already committed. The same request or a separately
      // authorized worker can retry this exact immutable cohort.
      return "pending";
    }
  }

  async retryProviderCleanup(actor: Actor, clientId: string, signal: AbortSignal) {
    checkCancellation(signal);
    const who = this.#actor(actor);
    this.#scope(clientId);
    if (!(await this.#admin(who, { action: "retryProviderCleanup", target: clientId }, signal)))
      throw forbidden();
    return this.#cleanup([clientId], undefined, signal);
  }

  #cleanup(clientIds: readonly string[], operationId: string | undefined, signal: AbortSignal) {
    const revoke = this.#options.revokeRefresh;
    if (!revoke) throw unavailable();
    return runRefreshCleanup(
      this.pool,
      this.#deployment,
      this.#options.cipher,
      revoke,
      clientIds,
      operationId,
      signal,
    );
  }

  async #revoke(
    actor: Actor,
    request: ManagementRequest,
    operationId: string,
    signal: AbortSignal,
  ): Promise<Receipt> {
    checkCancellation(signal);
    const who = this.#actor(actor);
    if (!identifier(operationId)) throw invalid();
    const { selector, target } = this.#selector(request);
    const fields = { op: "revoke", actor: who.principal, target, selector, operationId };
    if (selector === "family" || (selector === "human" && target === who.principal)) {
      try {
        return readReceipt(await this.#management(fields, signal));
      } catch (error) {
        if (!(error instanceof HeimdallError) || error.code !== "forbidden") throw error;
      }
    }
    if (!(await this.#admin(who, request, signal))) throw forbidden();
    return readReceipt(await this.#management({ ...fields, admin: true }, signal));
  }
}

function readReceipt(row: Fields): Receipt {
  if (!millis(row.revision) || typeof row.replayed !== "boolean") throw unavailable();
  return { revision: row.revision, replayed: row.replayed };
}

function readSession(row: SessionInfo): SessionInfo {
  if (
    !row ||
    !familyId(row.sessionId) ||
    !validClientId(row.clientId) ||
    !millis(row.createdAt) ||
    !millis(row.lastSeenAt) ||
    !millis(row.expiresAt) ||
    row.lastSeenAt < row.createdAt ||
    row.expiresAt <= row.createdAt ||
    (row.revokedAt !== undefined && (!millis(row.revokedAt) || row.revokedAt < row.createdAt)) ||
    (row.deviceLabel !== undefined && typeof row.deviceLabel !== "string")
  )
    throw unavailable();
  return row;
}
