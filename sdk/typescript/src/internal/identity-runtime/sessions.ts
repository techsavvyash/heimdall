import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import type { Principal } from "../../runtime.js";
import { createRefreshRevocationEndpoint, createTokenEndpoint } from "../browser-oidc.js";
import { encodeIdentity, decodeIdentity } from "../identity-encoding.js";
import { HeimdallError, checkCancellation } from "../errors.js";
import { SessionRuntime } from "../sessions-v06/runtime.js";
import type { ManagementRequest, Options } from "../sessions-v06/types.js";
import type {
  BoundIdentity,
  IdentityOptions,
  Ports,
  SessionControls,
  SignInClient,
} from "./types.js";
import { checkWorkspace } from "./policy.js";
import { secretBytes } from "../sign-in/transport.js";

function denied(): never {
  throw new HeimdallError("unauthenticated");
}
export function requestSignal(call: { signal: AbortSignal }) {
  if (!(call?.signal instanceof AbortSignal)) throw new HeimdallError("invalid_argument");
  checkCancellation(call.signal);
  return call.signal;
}

export function configureSessions(
  ports: Ports,
  options: IdentityOptions,
  clients: readonly SignInClient[],
  checkSession: NonNullable<Options["checkSession"]>,
) {
  const { auth, storage } = ports;
  const endpoints = new Map(
    clients.map((c) => [
      c.clientId,
      {
        tokens: createTokenEndpoint(ports.tokenEndpoint, c.clientId, c.clientSecret),
        revoke: createRefreshRevocationEndpoint(
          ports.revocationEndpoint,
          c.clientId,
          c.clientSecret,
        ),
      },
    ]),
  );
  const verifyAccess: Options["verifyAccess"] = async (scope, access, signal) => {
    const principal = await auth.verifyClient(access, scope.clientId, signal);
    return {
      issuer: principal.issuer,
      subject: principal.subject,
      clientId: scope.clientId,
      audience: [scope.audience],
      active: true,
      expiresAt: principal.expiresAt,
      principal,
    };
  };
  const runtime = new SessionRuntime(storage.pool, ports.scope, {
    ...(ports.agentClients ? { agentClients: ports.agentClients } : {}),
    clients: Object.fromEntries(
      clients.map((c) => [c.clientId, c.limits ?? { absoluteMs: 28_800_000, idleMs: 1_800_000 }]),
    ),
    cipher: storage.cipher,
    ...(options.workspace ? { workspace: options.workspace } : {}),
    ...(options.authorizeManagement
      ? {
          authorizeManagement: (scope, actor, request, signal) =>
            options.authorizeManagement!(
              scope,
              Object.freeze(decodeIdentity(actor.principal)),
              Object.freeze({ ...request }),
              signal,
            ),
        }
      : {}),
    checkSession,
    verifyAccess,
    async exchangeRefresh(scope, refresh, signal, capture) {
      const endpoint = endpoints.get(scope.clientId);
      if (!endpoint) return denied();
      const tokens = await endpoint.tokens.refresh(refresh, signal);
      await capture(tokens);
      const { issuer, subject, clientId, audience, expiresAt } = await verifyAccess(
        scope,
        tokens.accessToken,
        signal,
      );
      return {
        evidence: {
          kind: "human",
          source: "refresh",
          issuer,
          subject,
          clientId,
          audience,
          active: true,
          expiresAt,
          proofId: createHash("sha256").update(refresh).digest("hex"),
        },
        tokens,
      };
    },
    async revokeRefresh(scope, refresh, signal) {
      const endpoint = endpoints.get(scope.clientId);
      if (!endpoint) return denied();
      await endpoint.revoke(refresh, signal);
    },
  });
  auth.enableBoundSessions(async (handle, clientId, activity, signal) => {
    if (!secretBytes(handle) || !endpoints.has(clientId)) return denied();
    const { live, family, enterpriseEvidence, authenticatedAt } = await runtime.use(
      clientId,
      { handle },
      signal,
    );
    const principal = live.principal;
    if (
      !principal ||
      family.kind !== "human" ||
      principal.kind !== "human" ||
      family.principal !== encodeIdentity(principal.issuer, principal.subject)
    )
      return denied();
    return {
      principal,
      ...(enterpriseEvidence ? { enterprise: enterpriseEvidence } : {}),
      ...(authenticatedAt ? { authenticatedAt } : {}),
      async check(workspaceId, authorized, operation) {
        const use = { handle, ...(workspaceId === null ? {} : { workspaceId }) };
        // Never renew idle clocks for background work, failures or attempts.
        if (authorized) {
          await runtime.check(clientId, { ...use, activity }, operation);
          return;
        }
        const current = await runtime.use(clientId, use, operation);
        if (
          current.family.familyId !== family.familyId ||
          current.family.principal !== family.principal ||
          !current.live.principal ||
          current.live.principal.grantedScopes?.join(" ") !== principal.grantedScopes?.join(" ")
        )
          return denied();
        if (workspaceId !== null)
          await checkWorkspace(
            ports,
            options,
            workspaceId,
            clientId,
            principal.subject,
            enterpriseEvidence,
            operation,
          );
      },
    };
  });
  return runtime;
}

export function controls(
  ports: Ports,
  runtime: SessionRuntime,
): Pick<BoundIdentity, "sessions" | "authenticate"> {
  const authorize = async (actor: Principal, request: ManagementRequest, signal: AbortSignal) => {
    if (!ports.auth.owns(actor)) return denied();
    const who = { principal: encodeIdentity(actor.issuer, actor.subject) };
    const action = {
      list: "sessions.list",
      revoke: "sessions.revoke",
      revokeAll: "sessions.revoke_all",
      revokeByClient: "sessions.revoke_by_client",
      retryProviderCleanup: "sessions.retry_provider_cleanup",
    }[request.action];
    const permitted = await ports.auth.checkPermission(
      actor,
      null,
      action,
      ports.modelId,
      ports.manifestVersion,
      (s) => runtime.canManage(who, request, s),
      signal,
    );
    if (!permitted) throw new HeimdallError("forbidden");
    return who;
  };
  const mutation =
    (action: "revoke" | "revokeAll" | "revokeByClient"): SessionControls["revoke"] =>
    async (actor, target, call) => {
      const signal = requestSignal(call);
      const operationId = call.idempotencyKey;
      const who = await authorize(actor, { action, target }, signal);
      const receipt = await runtime[action](who, target, operationId, signal);
      const providerCleanup =
        action === "revokeByClient"
          ? await runtime.cleanupClientOperation(target, operationId, signal)
          : await runtime.cleanupOperation(operationId, signal);
      return { operationId, status: "confirmed", ...receipt, providerCleanup };
    };
  const sessions: SessionControls = {
    async list(actor, subject, query) {
      const signal = requestSignal(query);
      const { signal: _, ...page } = query;
      const who = await authorize(actor, { action: "list", target: subject }, signal);
      return runtime.list(who, subject, page, signal);
    },
    revoke: mutation("revoke"),
    revokeAll: mutation("revokeAll"),
    revokeByClient: mutation("revokeByClient"),
    async retryProviderCleanup(actor, clientId, call) {
      const signal = requestSignal(call);
      const who = await authorize(
        actor,
        { action: "retryProviderCleanup", target: clientId },
        signal,
      );
      return runtime.retryProviderCleanup(who, clientId, signal);
    },
    async refresh(credential, call) {
      const signal = requestSignal(call);
      if (!credential || !secretBytes(credential.handle)) return denied();
      const { clientId, handle } = credential;
      await ports.storage.ready(signal);
      const family = await runtime.refresh(clientId, { handle }, signal);
      return { clientId, handle, sessionId: family.familyId, expiresAt: family.expiresAt };
    },
  };
  return {
    sessions: Object.freeze(sessions),
    async authenticate(credential, options) {
      const signal = requestSignal(options);
      if (
        !credential ||
        typeof credential.clientId !== "string" ||
        (options.activity !== undefined && typeof options.activity !== "boolean")
      )
        throw new HeimdallError("invalid_argument");
      const principal = await Effect.runPromise(
        ports.auth.authenticateEffect(
          credential.handle,
          credential.clientId,
          options.activity === true,
          signal,
        ),
      );
      return principal as Principal;
    },
  };
}
