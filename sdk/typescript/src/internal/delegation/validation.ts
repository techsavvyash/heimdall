import { createHash } from "node:crypto";
import { HeimdallError } from "../errors.js";
import type { ActorRef, Caller, ExecutionEvidence, Limits, Scope, Target } from "./types.js";

const identifierPattern = /^[A-Za-z0-9_-]+(?![\s\S])/;
const clientPattern = /^[A-Za-z0-9_-]+(@[A-Za-z0-9_-]+)?(?![\s\S])/;
const permissionPattern = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*(?![\s\S])/;
const resourceTypePattern = /^[a-z][a-z0-9_]{0,63}(?![\s\S])/;
const digestPattern = /^[a-f0-9]{64}(?![\s\S])/;

export function invalid(): never {
  throw new HeimdallError("invalid_argument");
}

export function forbidden(): never {
  throw new HeimdallError("forbidden");
}

export function unavailable(): never {
  throw new HeimdallError("unavailable");
}

function text(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.isWellFormed() &&
    !value.includes("\0") &&
    Buffer.byteLength(value) <= max
  );
}

export function identifier(value: unknown, max = 128): value is string {
  return text(value, max) && identifierPattern.test(value);
}

export function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export function validateScope(scope: Scope): void {
  if (
    !identifier(scope?.productId, 64) ||
    !identifier(scope.environment, 64) ||
    !identifier(scope.workspaceId)
  )
    invalid();
}

export function validateLimits(limits: Limits): void {
  if (!positive(limits?.maxDepth) || limits.maxDepth > 32 || !positive(limits.maxLifetimeMs))
    invalid();
}

export function validClient(clientId: unknown, audience: unknown): boolean {
  return text(clientId, 128) && clientPattern.test(clientId) && text(audience, 2048);
}

export function actorRef(actor: ActorRef): ActorRef {
  if (
    (actor?.kind !== "human" && actor?.kind !== "agent") ||
    !text(actor.issuer, 2048) ||
    !text(actor.subject, 1024)
  )
    invalid();
  return { kind: actor.kind, issuer: actor.issuer, subject: actor.subject };
}

export function actorFields(actor: ActorRef): string[] {
  return [actor.kind, actor.issuer, actor.subject];
}

export function sameActor(left: ActorRef, right: ActorRef): boolean {
  return left.kind === right.kind && left.issuer === right.issuer && left.subject === right.subject;
}

export function targetRef(target: Target): Target {
  if (!text(target?.permission, 128) || !permissionPattern.test(target.permission)) invalid();
  const { permission, resourceType, resourceId } = target;
  if (resourceType === undefined && resourceId === undefined) return { permission };
  if (!text(resourceType, 64) || !resourceTypePattern.test(resourceType) || !identifier(resourceId))
    invalid();
  return { permission, resourceType, resourceId };
}

export function targetKey(target: Target): string {
  return [target.permission, target.resourceType ?? "", target.resourceId ?? ""].join(":");
}

export function targetRefs(targets: readonly Target[]): Target[] {
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > 64) invalid();
  const normalized = Array.from(targets, targetRef);
  const unique = new Map(normalized.map((target) => [targetKey(target), target]));
  if (unique.size !== normalized.length) invalid();
  return [...unique.keys()].sort().map((key) => unique.get(key)!);
}

export function includesTarget(targets: readonly Target[], target: Target): boolean {
  return targets.some((candidate) => targetKey(candidate) === targetKey(target));
}

export function executionEvidence(evidence: ExecutionEvidence): ExecutionEvidence {
  if (
    !identifier(evidence?.executionId) ||
    !validClient(evidence.clientId, evidence.audience) ||
    !text(evidence.proofDigest, 64) ||
    !digestPattern.test(evidence.proofDigest)
  )
    invalid();
  const { clientId, audience, mode, authorityId, executionId, proofDigest } = evidence;
  const normalized = {
    executor: actorRef(evidence.executor),
    clientId,
    audience,
    executionId,
    mode,
    proofDigest,
  };
  if (mode === "independent" && authorityId === undefined) return normalized;
  if ((mode === "delegated" || mode === "instructed") && identifier(authorityId))
    return { ...normalized, authorityId };
  return invalid();
}

export function evidenceFields(evidence: ExecutionEvidence): string[] {
  return [
    ...actorFields(evidence.executor),
    evidence.clientId,
    evidence.audience,
    evidence.executionId,
    evidence.mode,
    evidence.authorityId ?? "",
    evidence.proofDigest,
  ];
}

export function callerRef(caller: Caller): Caller {
  if (!validClient(caller?.clientId, caller?.audience)) invalid();
  const result = {
    actor: actorRef(caller.actor),
    clientId: caller.clientId,
    audience: caller.audience,
  };
  if (caller.execution === undefined) {
    if (result.actor.kind === "agent") forbidden();
    return result;
  }
  const execution = executionEvidence(caller.execution);
  if (
    !sameActor(result.actor, execution.executor) ||
    result.clientId !== execution.clientId ||
    result.audience !== execution.audience
  )
    forbidden();
  return { ...result, execution };
}

export function callerFields(caller: Caller): string[] {
  return [
    ...actorFields(caller.actor),
    caller.clientId,
    caller.audience,
    ...(caller.execution === undefined
      ? ["unbound"]
      : ["bound", ...evidenceFields(caller.execution)]),
  ];
}

export function operationDigest(command: string, ...fields: string[]): string {
  const hash = createHash("sha256");
  for (const field of ["heimdall/delegation/v1", command, ...fields]) {
    hash.update(String(Buffer.byteLength(field)));
    hash.update(":");
    hash.update(field);
  }
  return hash.digest("hex");
}

export function identicalProof(first: ExecutionEvidence, second: ExecutionEvidence): boolean {
  const firstFields = evidenceFields(first);
  return evidenceFields(second).every((field, index) => firstFields[index] === field);
}
