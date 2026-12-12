import type { Pool } from "pg";
import { HeimdallError } from "./errors.js";
import {
  checkMembershipGenerationReadiness,
  readMembershipGeneration,
} from "./postgres/membership-generations.js";
import { tenantRolePolicy, type WorkspaceRolePolicyOptions } from "./role-policy.js";
import { checkRolePolicyReadiness, postgresRolePolicyStore } from "./rolepolicy/postgres.js";
import { membershipTuple, sameBinding, validBinding, validScope } from "./rolepolicy/tuples.js";
import type { Binding, Definition, Ports, Tuple } from "./rolepolicy/types.js";

type Graph = {
  checkMembership(user: string, workspaceId: string, signal: AbortSignal): Promise<boolean>;
  checkRole(user: string, workspaceId: string, role: string, signal: AbortSignal): Promise<boolean>;
  hasTuple(tuple: Tuple, signal: AbortSignal): Promise<boolean>;
  writeTuples(writes: Tuple[], deletes: Tuple[], signal: AbortSignal): Promise<void>;
};
type Input = Pick<
  Parameters<typeof tenantRolePolicy>[2],
  "verifyActor" | "hasPermission" | "audit"
> & {
  productId: string;
  environment: string;
  definition?: Definition;
  pool?: Pool;
  options?: WorkspaceRolePolicyOptions;
  graph?: Graph;
  modelForBinding?: (binding: Binding, signal: AbortSignal) => Promise<Graph>;
};

export function createRolePolicyRuntime(input: Input) {
  if (!input.definition) {
    if (input.options) throw new HeimdallError("invalid_argument");
    return undefined;
  }
  const {
    productId,
    environment,
    pool,
    options,
    graph,
    verifyActor,
    hasPermission,
    audit,
    modelForBinding,
  } = input;
  const definition = structuredClone(input.definition);
  const scoped = (workspaceId: string) => ({ productId, environment, workspaceId });
  if (
    !validScope(scoped("startup")) ||
    !validBinding(definition.binding) ||
    !definition.mapping ||
    !pool ||
    typeof pool.connect !== "function" ||
    !options ||
    (options.previousDeployments !== undefined &&
      (!Array.isArray(options.previousDeployments) ||
        (options.previousDeployments.length > 0 && typeof modelForBinding !== "function"))) ||
    (modelForBinding !== undefined && typeof modelForBinding !== "function") ||
    !graph ||
    [
      verifyActor,
      hasPermission,
      audit,
      options.authorize,
      options.authorizeGrant,
      options.authorizeMaintenance,
      options.verifyQuiescence,
      graph.checkMembership,
      graph.checkRole,
      graph.hasTuple,
      graph.writeTuples,
    ].some((candidate) => typeof candidate !== "function")
  )
    throw new HeimdallError("invalid_argument");
  const capturedOptions = Object.freeze({
    authorize: options.authorize,
    authorizeGrant: options.authorizeGrant,
    authorizeMaintenance: options.authorizeMaintenance,
    verifyQuiescence: options.verifyQuiescence,
  });
  const store = postgresRolePolicyStore(pool);
  const customRoles = Object.keys(definition.mapping.customPermissions).length !== 0;
  async function resolve(binding: Binding, signal: AbortSignal) {
    if (sameBinding(definition.binding, binding)) return graph!;
    if (
      !modelForBinding ||
      !validBinding(binding) ||
      binding.storeId !== definition.binding.storeId ||
      binding.manifestVersion >= definition.binding.manifestVersion
    )
      throw new HeimdallError("unavailable");
    const resolved = await modelForBinding(Object.freeze({ ...binding }), signal);
    if (
      !resolved ||
      typeof resolved.hasTuple !== "function" ||
      typeof resolved.writeTuples !== "function"
    )
      throw new HeimdallError("unavailable");
    return resolved;
  }
  const operation: Pick<Ports, "generation" | "hasRole" | "apply" | "matches"> = {
    async generation(scope, user, signal) {
      const generation = await readMembershipGeneration(
        pool,
        { ...scope, principal: user },
        signal,
      );
      if (!generation || !(await graph.checkMembership(user, scope.workspaceId, signal))) return 0;
      return generation;
    },
    hasRole: (scope, user, role, signal) => graph.checkRole(user, scope.workspaceId, role, signal),
    async apply(_scope, binding, changes, signal) {
      const writes: Tuple[] = [];
      const deletes: Tuple[] = [];
      for (const { tuple, before, present } of changes) {
        if (before !== present) (present ? writes : deletes).push(tuple);
      }
      if (writes.length || deletes.length)
        await (await resolve(binding, signal)).writeTuples(writes, deletes, signal);
    },
    async matches(_scope, binding, changes, signal) {
      if (!changes.length) return true;
      const pinned = await resolve(binding, signal);
      for (const { tuple, present } of changes)
        if ((await pinned.hasTuple(tuple, signal)) !== present) return false;
      return true;
    },
  };
  return Object.freeze({
    async ready(signal: AbortSignal) {
      await checkMembershipGenerationReadiness(pool, signal);
      await checkRolePolicyReadiness(pool, signal);
    },
    async allows(workspaceId: string, signal: AbortSignal) {
      await store.ready(scoped(workspaceId), definition.binding, signal);
      return true;
    },
    requireBinding(workspaceId: string, revision: string, signal: AbortSignal) {
      return store.requireBinding(scoped(workspaceId), definition.binding, revision, signal);
    },
    async membershipTuple(
      user: string,
      workspaceId: string,
      signal: AbortSignal,
    ): Promise<Tuple | undefined> {
      if (!customRoles) return undefined;
      const scope = scoped(workspaceId);
      const generation = await readMembershipGeneration(
        pool,
        { ...scope, principal: user },
        signal,
      );
      return generation ? membershipTuple(scope, user, generation) : undefined;
    },
    tenant(workspaceId: string) {
      return tenantRolePolicy(definition, scoped(workspaceId), {
        store,
        ...operation,
        options: capturedOptions,
        verifyActor,
        hasPermission,
        audit,
        verifyBinding: async (binding, signal) => {
          await resolve(binding, signal);
        },
      });
    },
  });
}
