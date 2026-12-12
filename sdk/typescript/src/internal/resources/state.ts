import { createHash } from "node:crypto";
import { HeimdallError } from "../errors.js";
import { decodeIdentity } from "../identity-encoding.js";
import type {
  Command,
  Definition,
  Incarnation,
  Mutation,
  ResourceRef,
  ResourceScope,
  Tuple,
} from "./types.js";

function hash(value: readonly unknown[]): string {
  return hashText(JSON.stringify(value));
}
export function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
export const token = (value: unknown, max = 128): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  !/[^A-Za-z0-9_-]/.test(value);
export const kind = (value: unknown): value is Mutation["kind"] =>
  value === "initialize" || value === "grant" || value === "revoke" || value === "retire";
export const digest = (value: unknown): value is string =>
  typeof value === "string" && value.length === 64 && !/[^a-f0-9]/.test(value);
export const revision = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[1-9][0-9]{0,18}(?![\s\S])/.test(value) &&
  BigInt(value) <= 9223372036854775807n;
const name = (value: unknown, max = 64): value is string =>
  typeof value === "string" && value.length <= max && /^[a-z][a-z0-9_]*(?![\s\S])/.test(value);
export const timestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const generation = (value: unknown): value is number => timestamp(value) && value > 0;
export function canonicalUser(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    decodeIdentity(value);
    return true;
  } catch {
    return false;
  }
}
export const validRef = (ref: ResourceRef | undefined): ref is ResourceRef =>
  !!ref && token(ref.workspaceId) && name(ref.type, 48) && token(ref.id);
export function validScope(scope: ResourceScope): boolean {
  return (
    !!scope &&
    token(scope.productId, 64) &&
    token(scope.environment, 64) &&
    token(scope.modelId) &&
    token(scope.storeId) &&
    digest(scope.modelHash) &&
    generation(scope.manifestVersion) &&
    (scope.policyRevision === undefined || token(scope.policyRevision))
  );
}
export function layoutPin(
  scope: ResourceScope,
  workspaceId: string,
  definition: Definition,
): string {
  return hash([
    "heimdall.resource-layout.v1",
    scope.productId,
    scope.environment,
    workspaceId,
    scope.storeId,
    definition.graphType,
    definition.creatorRelation ?? null,
    Object.keys(definition.relations)
      .sort()
      .map((name) => {
        const { assignment, kind } = definition.relations[name]!;
        return [name, assignment, kind];
      }),
  ]);
}

export function operationPin(scope: ResourceScope, layout: string): string {
  return hash([
    "heimdall.resource-operation-pin.v1",
    layout,
    scope.modelId,
    scope.modelHash,
    scope.manifestVersion,
    scope.policyRevision ?? null,
  ]);
}

export function operationKey(scope: ResourceScope, request: Mutation): string {
  return hash([
    "heimdall.resource-operation.v1",
    scope.productId,
    scope.environment,
    request.kind,
    request.actor,
    hashText(request.idempotencyKey),
  ]);
}
export function requestDigest(
  id: string,
  ref: ResourceRef,
  request: Mutation,
  binding: string,
): string {
  return hash([
    "heimdall.resource-request.v1",
    id,
    ref.workspaceId,
    ref.type,
    ref.id,
    request.incarnation,
    request.relation ?? null,
    request.target ?? null,
    request.expiresAt ?? null,
    binding,
  ]);
}
export function object(
  scope: ResourceScope,
  ref: Incarnation,
  graphType: string,
  history = false,
): string {
  const component = history
    ? "heimdall.resource-authorship.v1"
    : "heimdall.resource-incarnation.v1";
  return (
    graphType +
    ":" +
    hash([
      component,
      scope.productId,
      scope.environment,
      ref.workspaceId,
      ref.type,
      ref.id,
      ref.incarnation,
    ])
  );
}
export function generationSubject(
  scope: ResourceScope,
  workspace: string,
  user: string,
  lifetime: number,
): string {
  return (
    "user:heimdall_generation_v1_" +
    hash([
      "heimdall.resource-assignee.v1",
      scope.productId,
      scope.environment,
      workspace,
      user,
      lifetime,
    ])
  );
}
export const workspaceMembers = (workspace: string) => "workspace:" + workspace + "#member";
export function parent(scope: ResourceScope, ref: Incarnation, definition: Definition): Tuple {
  return {
    user: "workspace:" + ref.workspaceId,
    relation: "parent",
    object: object(scope, ref, definition.graphType),
  };
}
export function author(
  scope: ResourceScope,
  ref: Incarnation,
  definition: Definition,
  user: string,
): Tuple {
  return {
    user,
    relation: definition.relations[definition.creatorRelation!]!.assignment,
    object: object(scope, ref, definition.graphType, true),
  };
}
export function edge(
  scope: ResourceScope,
  ref: Incarnation,
  definition: Definition,
  name: string,
  user: string,
): Tuple {
  return {
    user,
    relation: definition.relations[name]!.assignment,
    object: object(scope, ref, definition.graphType),
  };
}
export function validDefinition(definition: Definition, type: string): boolean {
  if (
    definition.graphType !== "resource_" + type ||
    !definition.relations ||
    typeof definition.relations !== "object"
  )
    return false;
  const assignments = new Set<string>();
  for (const [relation, mapping] of Object.entries(definition.relations)) {
    if (
      !name(relation) ||
      !mapping ||
      !/^r_(0|[1-9][0-9]?)(?![\s\S])/.test(mapping.assignment) ||
      !name(mapping.manage) ||
      !["user", "workspace_members"].includes(mapping.kind) ||
      assignments.has(mapping.assignment)
    )
      return false;
    assignments.add(mapping.assignment);
  }
  return (
    definition.creatorRelation === undefined ||
    (Object.hasOwn(definition.relations, definition.creatorRelation) &&
      definition.relations[definition.creatorRelation]?.kind === "user")
  );
}

export function validateCommand(
  command: Command,
  scope: ResourceScope,
  definition: Definition,
): void {
  const {
    resource,
    actor,
    kind: effect,
    actorGeneration,
    target,
    targetGeneration,
    relation,
    manage,
    creatorRelation,
    expiresAt,
    edgeSubject,
  } = command;
  const assigned =
    relation && Object.hasOwn(definition.relations, relation)
      ? definition.relations[relation]
      : undefined;
  if (!validRef(resource) || !token(resource.incarnation)) throw new HeimdallError("unavailable");
  const layout = layoutPin(scope, resource.workspaceId, definition);
  const base =
    kind(effect) &&
    canonicalUser(actor) &&
    generation(actorGeneration) &&
    layout === command.pin &&
    operationPin(scope, layout) === command.operationPin &&
    creatorRelation === (definition.creatorRelation ?? null) &&
    (expiresAt === null || timestamp(expiresAt));
  const blankTarget = target === null && targetGeneration === null;
  let valid = false;
  if (effect === "initialize" || effect === "retire") {
    const createsAuthor = effect === "initialize" && creatorRelation !== null;
    valid =
      blankTarget &&
      manage === null &&
      (createsAuthor
        ? relation === creatorRelation &&
          edgeSubject === generationSubject(scope, resource.workspaceId, actor, actorGeneration)
        : relation === null && edgeSubject === null && expiresAt === null);
  } else if (
    assigned &&
    relation !== creatorRelation &&
    assigned.manage === manage &&
    (effect !== "revoke" || expiresAt === null)
  ) {
    valid =
      assigned.kind === "workspace_members"
        ? blankTarget && edgeSubject === workspaceMembers(resource.workspaceId)
        : canonicalUser(target) &&
          generation(targetGeneration) &&
          edgeSubject === generationSubject(scope, resource.workspaceId, target, targetGeneration);
  }
  if (!base || !valid) throw new HeimdallError("unavailable");
}
