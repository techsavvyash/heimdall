import type { Pool } from "pg";
import {
  createResourceAdministration,
  type ResourceManagementOptions,
} from "../resource-administration.js";
import { HeimdallError } from "./errors.js";
import {
  checkMembershipGenerationReadiness,
  readMembershipGeneration,
} from "./postgres/membership-generations.js";
import { createResourceStore } from "./resources/postgres.js";
import { createResourceRuntime } from "./resources/runtime.js";
import { validDefinition } from "./resources/state.js";
import type { Definition, Graph, ResourceScope } from "./resources/types.js";
import type { compileTenantModel } from "./tenant-model.js";

type Manifest = Parameters<typeof compileTenantModel>[0];
type Artifact = ReturnType<typeof compileTenantModel>;
type Actors = Parameters<typeof createResourceAdministration>[1];

type ResourceGraph = {
  checkMembership(user: string, workspaceId: string, signal: AbortSignal): Promise<boolean>;
  hasTuple: Graph["has"];
  checkTuple: Graph["check"];
  writeTuples: Graph["write"];
};

function invalid(): never {
  throw new HeimdallError("invalid_argument");
}

// Capture product callbacks and the validated manifest/compiled artifact before I/O.
export function captureResourceManagement(
  options: ResourceManagementOptions | undefined,
  manifest: Manifest,
  artifact: Artifact,
) {
  if (options === undefined) return undefined;
  if (!options || typeof options !== "object") return invalid();
  const { lookup, authorizeLifecycle, authorizeRecovery, verifyQuiescence, creatorRelations } =
    options;
  if (
    typeof lookup !== "function" ||
    (authorizeLifecycle !== undefined && typeof authorizeLifecycle !== "function") ||
    (authorizeRecovery !== undefined) !== (verifyQuiescence !== undefined) ||
    (authorizeRecovery !== undefined && typeof authorizeRecovery !== "function") ||
    (verifyQuiescence !== undefined && typeof verifyQuiescence !== "function") ||
    (creatorRelations !== undefined &&
      (!creatorRelations ||
        typeof creatorRelations !== "object" ||
        Array.isArray(creatorRelations)))
  )
    return invalid();
  const declared = manifest.resources;
  const mappings = artifact.resources;
  if (
    !declared ||
    !mappings ||
    Object.keys(declared).length === 0 ||
    Object.keys(declared).length !== Object.keys(mappings).length
  )
    return invalid();
  const creators = new Map(Object.entries(creatorRelations ?? {}));
  for (const [type, creator] of creators) {
    if (
      !Object.hasOwn(declared, type) ||
      typeof creator !== "string" ||
      !Object.hasOwn(declared[type]!.relations, creator) ||
      declared[type]!.relations[creator]?.kind !== "user"
    )
      return invalid();
  }
  const definitions = new Map<string, Definition>();
  for (const [type, specification] of Object.entries(declared)) {
    const mapping = Object.hasOwn(mappings, type) ? mappings[type] : undefined;
    if (
      !mapping ||
      Object.keys(mapping.relations).length !== Object.keys(specification.relations).length
    )
      return invalid();
    const relations: Record<string, Definition["relations"][string]> = Object.create(null);
    for (const [relation, config] of Object.entries(specification.relations)) {
      const compiled = Object.hasOwn(mapping.relations, relation)
        ? mapping.relations[relation]
        : undefined;
      if (
        !compiled ||
        compiled.kind !== config.kind ||
        !Object.hasOwn(specification.permissions, config.manage) ||
        !Object.hasOwn(mapping.permissions, config.manage)
      )
        return invalid();
      relations[relation] = Object.freeze({
        assignment: compiled.assignment,
        kind: compiled.kind,
        manage: config.manage,
      });
    }
    const creator = creators.get(type);
    const definition: Definition = Object.freeze({
      graphType: mapping.type,
      relations: Object.freeze(relations),
      ...(creator === undefined ? {} : { creatorRelation: creator }),
    });
    if (!validDefinition(definition, type)) return invalid();
    definitions.set(type, definition);
  }
  return Object.freeze({
    productId: manifest.productId,
    manifestVersion: manifest.version,
    modelHash: artifact.modelHash,
    definition: (type: string) => definitions.get(type),
    lookup,
    authorizeLifecycle,
    authorizeRecovery,
    verifyQuiescence: verifyQuiescence ?? (async () => false),
  });
}

type Captured = NonNullable<ReturnType<typeof captureResourceManagement>>;

export async function createManagedResources(
  config: Captured,
  options: {
    pool: Pool;
    scope: ResourceScope;
    graph: ResourceGraph;
    actors: Actors;
    now?: () => number;
  },
  signal: AbortSignal,
) {
  const { pool, scope: inputScope, graph, actors, now } = options;
  const scope = Object.freeze({ ...inputScope });
  if (
    !config ||
    scope.productId !== config.productId ||
    scope.manifestVersion !== config.manifestVersion ||
    scope.modelHash !== config.modelHash ||
    [
      graph?.checkMembership,
      graph?.hasTuple,
      graph?.checkTuple,
      graph?.writeTuples,
      actors?.verify,
      actors?.authorize,
      actors?.audit,
    ].some((callback) => typeof callback !== "function")
  )
    return invalid();
  const base: Parameters<typeof createResourceAdministration>[0] = {
    scope,
    store: createResourceStore(pool),
    graph: {
      has: (tuple, signal) => graph.hasTuple(tuple, signal),
      check: (tuple, signal) => graph.checkTuple(tuple, signal),
      write: (writes, deletes, signal) => graph.writeTuples(writes, deletes, signal),
    },
    lookup: config.lookup,
    definition: config.definition,
    generation: (workspaceId, principal, signal) =>
      readMembershipGeneration(
        pool,
        {
          productId: scope.productId,
          environment: scope.environment,
          workspaceId,
          principal,
        },
        signal,
      ),
    member: (workspaceId, user, signal) => graph.checkMembership(user, workspaceId, signal),
    verifyQuiescence: config.verifyQuiescence,
    ...(now === undefined ? {} : { now }),
  };
  const reader = createResourceRuntime({
    ...base,
    authorize: async () => false,
    audit: async () => {
      throw new HeimdallError("forbidden");
    },
  });
  await checkMembershipGenerationReadiness(pool, signal);
  await reader.ready(signal);
  return Object.freeze({
    administration: createResourceAdministration(base, actors),
    evaluate: reader.evaluate,
    resolve: reader.resolve,
  });
}
