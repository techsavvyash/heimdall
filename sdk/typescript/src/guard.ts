import { randomUUID } from "node:crypto";
import { auditDigest } from "./internal/audit-receipts.js";
import { checkCancellation, HeimdallError, redactError } from "./internal/errors.js";
import {
  digest,
  forbidden,
  invalid,
  permission,
  snapshot,
  token,
} from "./internal/outbound/binding.js";
import type { DecisionActor } from "./runtime.js";

type MaybePromise<T> = T | Promise<T>;

export interface GuardScope {
  readonly productId: string;
  readonly environment: string;
  readonly workspaceId: string;
}

export interface GuardResource {
  readonly type: string;
  readonly id: string;
  readonly incarnation: string;
}

export interface GuardEffect {
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly accountId: string;
  readonly destinationId: string;
  readonly contentDigest: string;
  readonly resource: GuardResource;
  readonly factsDigest?: string;
}

export interface GuardCheck {
  readonly permission: string;
  readonly resource?: GuardResource;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface GuardResolution<Delivery> {
  readonly effect: GuardEffect;
  /** JSON-compatible product data for the connector. External credentials belong in the connector. */
  readonly delivery: Delivery;
}

export interface GuardActor {
  readonly kind: "human" | "agent";
  readonly issuer: string;
  readonly subject: string;
}

export interface GuardIdentity {
  readonly actor: GuardActor;
  readonly authority: GuardActor;
  readonly mode: "independent" | "delegated" | "instructed";
  readonly executionId?: string;
  readonly initiator?: GuardActor;
}

type AuthorizationRequest = {
  readonly scope: GuardScope;
  readonly action: string;
  readonly operationId: string;
};

export interface GuardEvidence extends AuthorizationRequest {
  readonly effect: GuardEffect;
  readonly effectDigest: string;
  readonly decisionDigest: string;
  readonly identity: GuardIdentity;
}

type EvidenceCheck = (evidence: GuardEvidence, signal: AbortSignal) => MaybePromise<boolean>;

export interface Operation<Input, Delivery, Result> {
  readonly action: string;
  readonly resolve: (
    input: Input,
    scope: GuardScope,
    signal: AbortSignal,
  ) => MaybePromise<GuardResolution<Delivery>>;
  readonly requireAll: (resolution: GuardResolution<Delivery>) => readonly GuardCheck[];
  readonly execute: (
    resolution: GuardResolution<Delivery>,
    evidence: GuardEvidence,
    signal: AbortSignal,
  ) => MaybePromise<Result>;
  readonly recentAuthMaxAgeMs?: number;
  readonly approval?: EvidenceCheck;
  readonly taskBinding?: EvidenceCheck;
}

export interface GuardRequest {
  readonly signal?: AbortSignal;
  readonly operationKey?: string;
}

export type GuardedOperation<Input, Result> = (
  actor: DecisionActor,
  input: Input,
  request?: GuardRequest,
) => Promise<Result>;

export interface GuardAuthorization {
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly authenticatedAt?: number;
  readonly identity: GuardIdentity;
  readonly check: (
    check: GuardCheck,
    signal: AbortSignal,
  ) => Promise<{ readonly allowed: boolean; readonly bindingDigest?: string }>;
}

export type GuardAuthorize = (
  actor: DecisionActor,
  request: AuthorizationRequest,
  evaluate: (authorization: GuardAuthorization) => Promise<GuardEvidence>,
  signal: AbortSignal,
) => Promise<boolean>;

function scopeOf(scope: GuardScope): GuardScope {
  const { productId, environment, workspaceId } = scope ?? {};
  if (!token(productId) || !token(environment) || !token(workspaceId)) return invalid();
  return Object.freeze({ productId, environment, workspaceId });
}

function resourceOf(raw: GuardResource): GuardResource {
  const { type, id, incarnation } = raw ?? {};
  if (!permission(type) || type.includes(".") || !token(id) || !token(incarnation))
    return invalid();
  return Object.freeze({ type, id, incarnation });
}

function effectOf(raw: GuardEffect): GuardEffect {
  const {
    connectionId,
    connectionGeneration,
    accountId,
    destinationId,
    contentDigest,
    factsDigest,
  } = raw ?? {};
  if (
    !token(connectionId) ||
    !Number.isSafeInteger(connectionGeneration) ||
    connectionGeneration < 1 ||
    !token(accountId) ||
    !token(destinationId) ||
    !digest(contentDigest) ||
    (factsDigest !== undefined && !digest(factsDigest))
  )
    return invalid();
  return Object.freeze({
    connectionId,
    connectionGeneration,
    accountId,
    destinationId,
    contentDigest,
    resource: resourceOf(raw.resource),
    ...(factsDigest === undefined ? {} : { factsDigest }),
  });
}

function actorOf(raw: GuardActor): GuardActor {
  const { kind, issuer, subject } = raw ?? {};
  if (
    (kind !== "human" && kind !== "agent") ||
    ![issuer, subject].every((v) => typeof v === "string" && v.length > 0 && v.isWellFormed())
  )
    throw new HeimdallError("unauthenticated");
  return Object.freeze({ kind, issuer, subject });
}

function identityOf(raw: GuardIdentity): GuardIdentity {
  const actor = actorOf(raw?.actor);
  const authority = actorOf(raw.authority);
  const { mode, executionId } = raw;
  const initiator = raw.initiator === undefined ? undefined : actorOf(raw.initiator);
  const sameAuthority =
    actor.kind === authority.kind &&
    actor.issuer === authority.issuer &&
    actor.subject === authority.subject;
  if (
    (mode !== "independent" && mode !== "delegated" && mode !== "instructed") ||
    (mode === "instructed") !== (initiator !== undefined) ||
    (mode === "delegated") === sameAuthority ||
    (mode !== "independent" && !token(executionId)) ||
    (executionId !== undefined && !token(executionId))
  )
    throw new HeimdallError("unauthenticated");
  return Object.freeze({
    actor,
    authority,
    mode,
    ...(executionId === undefined ? {} : { executionId }),
    ...(initiator === undefined ? {} : { initiator }),
  });
}

function checkOf(raw: GuardCheck) {
  const name = raw?.permission;
  if (!permission(name)) return invalid();
  const resource = raw.resource === undefined ? undefined : resourceOf(raw.resource);
  const attributes = raw.attributes === undefined ? undefined : snapshot(raw.attributes);
  if (
    attributes &&
    (attributes.value === null ||
      typeof attributes.value !== "object" ||
      Array.isArray(attributes.value))
  )
    return invalid();
  return {
    check: Object.freeze({
      permission: name,
      ...(resource === undefined ? {} : { resource }),
      ...(attributes === undefined ? {} : { attributes: attributes.value }),
    }),
    binding: auditDigest({
      permission: name,
      resource: resource ?? null,
      attributes: attributes?.digest ?? null,
    }),
  };
}

function checksOf(checks: readonly GuardCheck[]) {
  if (!Array.isArray(checks) || !checks.length) return invalid();
  const bound = Array.from(checks, checkOf);
  bound.sort((left, right) =>
    left.binding < right.binding ? -1 : left.binding > right.binding ? 1 : 0,
  );
  if (new Set(bound.map(({ binding }) => binding)).size !== bound.length) return invalid();
  return bound;
}

function recent(authorization: GuardAuthorization, maxAge: number) {
  const now = authorization.now();
  const { authenticatedAt } = authorization;
  if (!Number.isSafeInteger(now) || now < 0) throw new HeimdallError("unavailable");
  if (
    authenticatedAt === undefined ||
    !Number.isSafeInteger(authenticatedAt) ||
    authenticatedAt <= 0 ||
    authenticatedAt > now ||
    now - authenticatedAt > maxAge
  )
    throw new HeimdallError("unauthenticated");
}

async function dependency<T>(signal: AbortSignal, callback: () => MaybePromise<T>): Promise<T> {
  checkCancellation(signal);
  try {
    const result = await callback();
    checkCancellation(signal);
    return result;
  } catch (error) {
    checkCancellation(signal);
    if (error instanceof HeimdallError) throw redactError(error);
    throw new HeimdallError("unavailable");
  }
}

export function createGuard<Input, Delivery, Result>(
  configuredScope: GuardScope,
  operation: Operation<Input, Delivery, Result>,
  authorize: GuardAuthorize,
): GuardedOperation<Input, Result> {
  const scope = scopeOf(configuredScope);
  const { action, resolve, requireAll, execute, approval, taskBinding, recentAuthMaxAgeMs } =
    operation ?? {};
  if (
    !permission(action) ||
    typeof resolve !== "function" ||
    typeof requireAll !== "function" ||
    typeof execute !== "function" ||
    typeof authorize !== "function" ||
    (approval !== undefined && typeof approval !== "function") ||
    (taskBinding !== undefined && typeof taskBinding !== "function") ||
    (recentAuthMaxAgeMs !== undefined &&
      (!Number.isSafeInteger(recentAuthMaxAgeMs) || recentAuthMaxAgeMs < 1))
  )
    return invalid();

  return async (actor, input, options = {}) => {
    if (
      !options ||
      typeof options !== "object" ||
      Object.keys(options).some((key) => key !== "signal" && key !== "operationKey")
    )
      return invalid();
    const caller = options.signal ?? new AbortController().signal;
    if (!(caller instanceof AbortSignal)) return invalid();
    checkCancellation(caller);
    const key = options.operationKey ?? randomUUID();
    if (!token(key)) return invalid();
    const operationId = auditDigest({
      domain: "heimdall.outbound.operation.v1",
      scope,
      action,
      key,
    });
    const request = Object.freeze({ scope, action, operationId });
    let evaluated = false;
    let dispatch: { resolved: GuardResolution<Delivery>; evidence: GuardEvidence } | undefined;
    const allowed = await authorize(
      actor,
      request,
      async (authorization) => {
        if (evaluated) return invalid();
        evaluated = true;
        const signal = AbortSignal.any([caller, authorization.signal]);
        checkCancellation(signal);
        const identity = identityOf(authorization.identity);
        if (typeof authorization.check !== "function" || typeof authorization.now !== "function")
          throw new HeimdallError("unavailable");
        if (identity.executionId && !taskBinding) return forbidden();

        const prepare = async (expectedEffect?: string) => {
          if (recentAuthMaxAgeMs !== undefined) recent(authorization, recentAuthMaxAgeMs);
          const raw = await dependency(signal, () => resolve(input, scope, signal));
          const effect = effectOf(raw?.effect);
          const delivery = snapshot(raw.delivery);
          const resolved = Object.freeze({ effect, delivery: delivery.value });
          const required = checksOf(requireAll(resolved));
          const effectDigest = auditDigest({
            domain: "heimdall.outbound.effect.v1",
            scope,
            action,
            effect,
            delivery: delivery.digest,
            checks: required.map(({ binding }) => binding),
          });
          if (expectedEffect !== undefined && effectDigest !== expectedEffect) return forbidden();
          const checked = [];
          for (const { check, binding } of required) {
            const result = await dependency(signal, () => authorization.check(check, signal));
            if (
              !result ||
              typeof result.allowed !== "boolean" ||
              (result.bindingDigest !== undefined && !digest(result.bindingDigest))
            )
              throw new HeimdallError("unavailable");
            if (!result.allowed) return forbidden();
            checked.push([binding, result.bindingDigest ?? null]);
          }
          const decisionDigest = auditDigest({ effectDigest, checked });
          const evidence = Object.freeze({
            ...request,
            effect,
            effectDigest,
            decisionDigest,
            identity,
          });
          return { resolved, evidence };
        };
        const verifyProof = async (evidence: GuardEvidence) => {
          if (
            identity.executionId &&
            (await dependency(signal, () => taskBinding!(evidence, signal))) !== true
          )
            return forbidden();
          if (approval && (await dependency(signal, () => approval(evidence, signal))) !== true)
            return forbidden();
        };

        const first = await prepare();
        await verifyProof(first.evidence);
        const latest = await prepare(first.evidence.effectDigest);
        if (first.evidence.decisionDigest !== latest.evidence.decisionDigest) return forbidden();
        await verifyProof(latest.evidence);
        dispatch = latest;
        return latest.evidence;
      },
      caller,
    );
    checkCancellation(caller);
    if (allowed !== true || !dispatch) return forbidden();

    try {
      return await execute(dispatch.resolved, dispatch.evidence, caller);
    } catch (error) {
      if (
        (caller.aborted && error === caller.reason) ||
        (error instanceof HeimdallError &&
          ["outcome_unknown", "cancelled", "deadline_exceeded"].includes(error.code)) ||
        (error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name))
      )
        throw new HeimdallError("outcome_unknown", operationId);
      throw error;
    }
  };
}
