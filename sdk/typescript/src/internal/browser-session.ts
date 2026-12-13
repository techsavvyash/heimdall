import * as Effect from "effect/Effect";
import { bounded } from "./audited-decision.js";
import { browserRead, browserWrite } from "./browser-storage.js";
import { domainPromise, domainSync } from "./effect-runtime.js";
import type { TenantSSOPolicySource } from "./audited-authentication.js";
import { readEnterpriseEvidence, validateEnterpriseEvidence } from "./enterprise-evidence.js";
import { createHash, randomBytes } from "node:crypto";
import type { AuditedAuthentication } from "./audited-authentication.js";
import type { createBrowserLoginHTTP } from "./browser-login-http.js";
import { checkCancellation, HeimdallError } from "./errors.js";
import { sessionIdentityContext } from "./identity-context.js";
import { sessionStatus } from "./session-contract.js";
import type { SessionRecords } from "./postgres/sessions.js";

type Login = Awaited<ReturnType<typeof createBrowserLoginHTTP>>;
type Options = {
  returnTo: string;
  absoluteLifetimeMs?: number;
  idleLifetimeMs?: number;
  federation?: {
    credential(signal: AbortSignal): Promise<string>;
  };
};

export function browserSession(
  login: Login,
  auth: Pick<AuditedAuthentication, "verify"> &
    Partial<Pick<AuditedAuthentication, "sessionPrincipal" | "verifyEffect">>,
  store: Pick<
    SessionRecords,
    "createSession" | "getSession" | "compareAndSwapSession" | "deleteSession"
  > &
    Partial<Pick<SessionRecords, "replaceSession">>,
  options: Options,
  now: () => number = Date.now,
  tenantSSOPolicy?: TenantSSOPolicySource,
) {
  const { returnTo, absoluteLifetimeMs = 28_800_000, idleLifetimeMs = 1_800_000 } = options;
  if (
    !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*(?![\s\S])/.test(returnTo) ||
    ![absoluteLifetimeMs, idleLifetimeMs].every((ms) => Number.isSafeInteger(ms) && ms >= 1000) ||
    idleLifetimeMs > absoluteLifetimeMs
  )
    throw new HeimdallError("invalid_argument");
  const { productId, environment, returnToKey, secure } = login.scope;
  const cookie = `${secure ? "__Host-" : ""}heimdall-${productId.length}-${productId}-${environment}-session`;

  const attributes = `Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  const sessionKey = (request: Request) => {
    const header = request.headers.get("cookie") ?? "";
    if (header.length > 16384) throw new HeimdallError("unauthenticated");
    const values = header
      .split(";")
      .map((item) => item.trim())
      .filter((item) => item.startsWith(cookie + "="));
    if (values.length === 0) return null;
    const opaque = values[0]!.slice(cookie.length + 1);
    if (
      values.length !== 1 ||
      !/^[A-Za-z0-9_-]{43}(?![\s\S])/.test(opaque) ||
      Buffer.from(opaque, "base64url").toString("base64url") !== opaque
    )
      throw new HeimdallError("unauthenticated");
    return createHash("sha256").update(opaque, "ascii").digest("base64url");
  };

  const loadPolicy = async (tenant: string, signal: AbortSignal) => {
    if (!/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(tenant))
      throw new HeimdallError("invalid_argument");
    if (!tenantSSOPolicy || !options.federation) throw new HeimdallError("unavailable");
    const operation = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const policy = await bounded((signal) => tenantSSOPolicy(tenant, signal), operation).catch(
      () => {
        checkCancellation(operation);
        throw new HeimdallError("unavailable");
      },
    );
    if (!policy || !Number.isSafeInteger(policy.maxAgeMs) || policy.maxAgeMs <= 0)
      throw new HeimdallError("unauthenticated");
    return { ...policy };
  };
  const credential = (signal: AbortSignal) => {
    const operation = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    return bounded((signal) => options.federation!.credential(signal), operation).catch(() => {
      checkCancellation(operation);
      throw new HeimdallError("unavailable");
    });
  };

  const authenticateEffect = (request: Request, caller: AbortSignal) =>
    Effect.gen(function* () {
      yield* domainSync(() => checkCancellation(caller));
      if (new URL(request.url).origin !== login.scope.origin)
        return yield* Effect.fail(new HeimdallError("unauthenticated"));
      const key = yield* domainSync(() => sessionKey(request));
      if (!key) return yield* Effect.fail(new HeimdallError("unauthenticated"));
      const existing = yield* domainPromise(() =>
        browserRead((signal) => store.getSession(key, signal), caller),
      );
      if (!existing) return yield* Effect.fail(new HeimdallError("unauthenticated"));
      let stored = existing;
      let payload = yield* domainSync(() => readSession(existing.value, existing.expiresAt));
      const status = yield* domainSync(() =>
        sessionStatus(
          payload,
          { ...payload, productId, environment, issuer: login.scope.issuer },
          now(),
          0,
        ),
      );
      if (status === "refreshing") return yield* Effect.fail(new HeimdallError("unavailable"));
      if (status === "reauth_required")
        return yield* Effect.fail(new HeimdallError("unauthenticated"));
      let refreshDeadline = Infinity;
      let refreshOperationId: string | undefined;
      let operation = caller;
      if (status === "refresh_required") {
        refreshDeadline = Math.min(payload.idleExpiresAt, now() + 15_000);
        const pending = {
          ...payload,
          state: "refreshing",
          refreshAttempt: { id: randomBytes(16).toString("hex"), expiresAt: refreshDeadline },
        } as const;
        refreshOperationId = pending.refreshAttempt.id;
        const revision = stored.revision;
        const claimed = yield* domainPromise(() =>
          browserWrite(
            (signal) =>
              store.compareAndSwapSession(
                key,
                revision,
                Buffer.from(JSON.stringify(pending)),
                payload.idleExpiresAt,
                signal,
              ),
            caller,
            pending.refreshAttempt.id,
          ),
        );
        if (!claimed) return yield* Effect.fail(new HeimdallError("unavailable"));
        stored = claimed;
        operation = AbortSignal.any([
          caller,
          AbortSignal.timeout(Math.max(0, refreshDeadline - now())),
        ]);
        if (now() >= refreshDeadline)
          return yield* Effect.fail(new HeimdallError("unauthenticated"));
        const tokens = yield* domainPromise(() =>
          browserWrite(
            (signal) => login.refresh(payload.refreshToken!, signal),
            operation,
            pending.refreshAttempt.id,
          ),
        );
        payload = { ...payload, ...tokens, accessTokenExpiresAt: Number.MAX_SAFE_INTEGER };
      }
      const context = yield* domainSync(() => sessionIdentityContext(key, stored.revision));
      const actor = yield* auth.verifyEffect
        ? auth.verifyEffect(payload.accessToken, context, operation)
        : domainPromise(() => auth.verify(payload.accessToken, context, operation));
      if (
        actor.productId !== productId ||
        actor.environment !== environment ||
        actor.issuer !== payload.issuer ||
        actor.subject !== payload.subject ||
        actor.policyVersion !== payload.policyVersion
      )
        return yield* Effect.fail(new HeimdallError("unauthenticated"));
      const at = now();
      const expires = Math.min(payload.absoluteExpiresAt, at + idleLifetimeMs);
      const accessExpires = Math.min(payload.accessTokenExpiresAt, actor.expiresAt);
      if (
        at >= Math.min(payload.idleExpiresAt, accessExpires, refreshDeadline) ||
        at < Math.max(payload.lastActivityAt, actor.identityValidatedAt)
      )
        return yield* Effect.fail(new HeimdallError("unauthenticated"));
      const revision = stored.revision;
      const updated = yield* domainPromise(() =>
        browserWrite(
          (signal) =>
            store.compareAndSwapSession(
              key,
              revision,
              Buffer.from(
                JSON.stringify({
                  ...payload,
                  lastActivityAt: at,
                  idleExpiresAt: expires,
                  accessTokenExpiresAt: accessExpires,
                  identityValidatedAt: actor.identityValidatedAt,
                }),
              ),
              expires,
              signal,
            ),
          operation,
          refreshOperationId,
        ),
      );
      yield* domainSync(() => checkCancellation(caller));
      if (!updated) {
        if (
          yield* domainPromise(() => browserRead((signal) => store.getSession(key, signal), caller))
        )
          return yield* Effect.fail(new HeimdallError("unavailable"));
        return yield* Effect.fail(new HeimdallError("unauthenticated"));
      }
      if (now() >= Math.min(expires, accessExpires, refreshDeadline))
        return yield* Effect.fail(new HeimdallError("unauthenticated"));
      return payload.enterpriseEvidence && auth.sessionPrincipal
        ? yield* domainSync(() => auth.sessionPrincipal!(actor, payload.enterpriseEvidence!))
        : actor;
    });

  return {
    start: login.start,
    async startFederation(
      request: Request,
      tenant: string,
      caller = request.signal,
    ): Promise<Response> {
      if (request.method !== "GET" || new URL(request.url).origin !== login.scope.origin)
        throw new HeimdallError("invalid_argument");
      const old = sessionKey(request);
      if (
        old &&
        (!store.replaceSession ||
          !(await browserRead((signal) => store.getSession(old, signal), caller)))
      )
        throw new HeimdallError("unauthenticated");
      const policy = await loadPolicy(tenant, caller);
      return login.startFederation(
        request,
        tenant,
        policy,
        await credential(caller),
        old ?? undefined,
        caller,
      );
    },
    async callback(request: Request, caller = request.signal): Promise<Response> {
      const params = new URL(request.url).searchParams;
      const tenant = params.get("tenant");
      let previous: { key: string; revision: string } | undefined;
      let result: Awaited<ReturnType<Login["callback"]>>;
      let enterprise: Awaited<ReturnType<Login["federationCallback"]>> | undefined;
      if (tenant === null) {
        result = await login.callback(request, caller);
      } else {
        if (params.getAll("tenant").length !== 1) throw new HeimdallError("unauthenticated");
        const old = sessionKey(request);
        if (old) {
          const stored =
            store.replaceSession &&
            (await browserRead((signal) => store.getSession(old, signal), caller));
          if (!stored) throw new HeimdallError("unauthenticated");
          previous = { key: old, revision: stored.revision };
        }
        const policy = await loadPolicy(tenant, caller);
        enterprise = await login.federationCallback(
          request,
          tenant,
          policy,
          await credential(caller),
          old ?? undefined,
          caller,
        );
        result = enterprise;
      }
      const { tokens, clearBindingCookie, returnToKey: actualKey } = result;
      if (actualKey !== returnToKey) throw new HeimdallError("unauthenticated");
      const signal = enterprise
        ? AbortSignal.any([caller, AbortSignal.timeout(Math.max(0, enterprise.expiresAt - now()))])
        : caller;
      const actor = await auth.verify(tokens.accessToken, "bearer", signal);
      if (
        actor.issuer !== tokens.identity.issuer ||
        actor.subject !== tokens.identity.subject ||
        actor.productId !== productId ||
        actor.environment !== environment
      )
        throw new HeimdallError("unauthenticated");
      if (enterprise && tenant !== null) {
        const policy = await loadPolicy(tenant, signal);
        validateEnterpriseEvidence(
          enterprise.evidence,
          { ...enterprise.evidence, ...policy },
          now(),
          policy.maxAgeMs,
        );
      }
      checkCancellation(caller);
      const issuedAt = now();
      if (enterprise && issuedAt >= enterprise.expiresAt)
        throw new HeimdallError("unauthenticated");
      const absoluteExpiresAt = issuedAt + absoluteLifetimeMs;
      const idleExpiresAt = issuedAt + idleLifetimeMs;
      if (!Number.isSafeInteger(absoluteExpiresAt)) throw new HeimdallError("invalid_argument");
      if (
        issuedAt >= Math.min(actor.expiresAt, tokens.accessExpiresAt) ||
        issuedAt < actor.identityValidatedAt
      )
        throw new HeimdallError("unauthenticated");
      const opaque = randomBytes(32).toString("base64url");
      const key = createHash("sha256").update(opaque, "ascii").digest("base64url");
      const payload = {
        schemaVersion: 1,
        productId,
        environment,
        issuer: actor.issuer,
        subject: actor.subject,
        policyVersion: actor.policyVersion,
        createdAt: actor.identityValidatedAt,
        lastActivityAt: issuedAt,
        absoluteExpiresAt,
        idleExpiresAt,
        accessTokenExpiresAt: Math.min(actor.expiresAt, tokens.accessExpiresAt),
        identityValidatedAt: actor.identityValidatedAt,
        state: "active",
        accessToken: tokens.accessToken,
        ...(enterprise ? { enterpriseEvidence: enterprise.evidence } : {}),
        ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
      };
      const value = Buffer.from(JSON.stringify(payload));
      const stored = await browserWrite(
        (operation) =>
          previous
            ? store.replaceSession!(
                previous.key,
                previous.revision,
                key,
                value,
                idleExpiresAt,
                operation,
              )
            : store.createSession(key, value, idleExpiresAt, operation),
        signal,
      );
      checkCancellation(signal);
      if (!stored || now() >= Math.min(idleExpiresAt, payload.accessTokenExpiresAt))
        throw new HeimdallError("unauthenticated");
      const headers = new Headers({
        location: returnTo,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      headers.append("set-cookie", clearBindingCookie);
      headers.append(
        "set-cookie",
        `${cookie}=${opaque}; Max-Age=${Math.floor(absoluteLifetimeMs / 1000)}; ${attributes}`,
      );
      return new Response(null, { status: 303, headers });
    },
    authenticateEffect,
    authenticate(request: Request) {
      return Effect.runPromise(authenticateEffect(request, request.signal));
    },

    async logout(request: Request, caller = request.signal): Promise<Response> {
      checkCancellation(caller);
      if (
        request.method !== "POST" ||
        new URL(request.url).origin !== login.scope.origin ||
        request.headers.get("origin") !== login.scope.origin
      )
        throw new HeimdallError("forbidden");
      const key = sessionKey(request);
      if (key) await browserWrite((signal) => store.deleteSession(key, signal), caller);
      checkCancellation(caller);
      return new Response(null, {
        status: 204,
        headers: {
          "cache-control": "no-store",
          "set-cookie": `${cookie}=; Max-Age=0; ${attributes}`,
        },
      });
    },
  };
}

type SessionPayload = Parameters<typeof sessionStatus>[0] & {
  accessToken: string;
  schemaVersion: 1;
};
export function readSession(bytes: Uint8Array, expires?: number): SessionPayload {
  try {
    const payload: SessionPayload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    const instants = [
      payload.createdAt,
      payload.lastActivityAt,
      payload.absoluteExpiresAt,
      payload.idleExpiresAt,
      payload.accessTokenExpiresAt,
      payload.identityValidatedAt,
    ];
    if (
      payload.schemaVersion !== 1 ||
      (expires !== undefined && payload.idleExpiresAt !== expires) ||
      !instants.every((at) => Number.isSafeInteger(at) && at >= 0) ||
      ![
        payload.productId,
        payload.environment,
        payload.issuer,
        payload.subject,
        payload.policyVersion,
        payload.accessToken,
      ].every((field) => typeof field === "string" && field.length > 0) ||
      (Object.hasOwn(payload, "refreshToken") &&
        (typeof payload.refreshToken !== "string" || !payload.refreshToken)) ||
      !["active", "refreshing", "reauth_required"].includes(payload.state) ||
      (payload.state === "refreshing"
        ? !payload.refreshAttempt ||
          typeof payload.refreshAttempt.id !== "string" ||
          !Number.isSafeInteger(payload.refreshAttempt.expiresAt)
        : Object.hasOwn(payload, "refreshAttempt"))
    )
      throw new Error();
    if (Object.hasOwn(payload, "enterpriseEvidence"))
      payload.enterpriseEvidence = readEnterpriseEvidence(payload.enterpriseEvidence);
    return payload;
  } catch {
    throw new HeimdallError("unavailable");
  }
}
