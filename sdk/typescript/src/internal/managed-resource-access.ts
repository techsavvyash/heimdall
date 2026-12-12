import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { DecisionActor, ResourceRef } from "../runtime.js";
import type { ResourceManagementOptions } from "../resource-administration.js";
import type { AuthorityCheck } from "./delegation/types.js";
import type { AuditedAuthentication } from "./audited-authentication.js";
import type { PinnedModel } from "./model-binding.js";
import type { policyAdministration } from "./policy-administration.js";
import type { ResourcePolicyOptions } from "./resource-policy.js";
import {
  captureAttributes,
  captureManagedPolicies,
  createManagedPolicyEvaluator,
} from "./managed-policy.js";
import { captureResourceManagement, createManagedResources } from "./resource-runtime.js";
import { HeimdallError } from "./errors.js";
import type { Person } from "./execution/proof.js";
import type { ResourceScope } from "./resources/types.js";

export type ResourceConditions = Readonly<{
  /** Authoritative product facts. Never forward request bodies here. */
  attributes?: Readonly<Record<string, unknown>>;
  /** If supplied, the product lookup must still point to this exact incarnation. */
  incarnation?: string;
}>;
type Manifest = Parameters<typeof captureResourceManagement>[1];
type Artifact = Parameters<typeof captureResourceManagement>[2];

export function captureResourceAccess(
  manifest: Manifest,
  artifact: Artifact,
  options?: ResourceManagementOptions,
  policies?: ResourcePolicyOptions,
) {
  const management = captureResourceManagement(options, manifest, artifact);
  if (!management) {
    if (policies !== undefined) throw new HeimdallError("invalid_argument");
    return;
  }
  const registry = captureManagedPolicies(manifest, policies);
  return Object.freeze({ management, registry });
}

type Ports = {
  pool: Pool;
  scope: ResourceScope;
  issuer: string;
  version: string;
  model: PinnedModel;
  auth: AuditedAuthentication;
  controls: ReturnType<typeof policyAdministration>;
  allows: (workspaceId: string, signal: AbortSignal) => Promise<boolean>;
};

function subjects(input: { actor: Person; authority: Person; initiator?: Person }) {
  const ref = (who: Person) => ({ kind: who.kind, id: who.subject });
  return {
    actor: ref(input.actor),
    authority: ref(input.authority),
    ...(input.initiator ? { initiator: ref(input.initiator) } : {}),
  };
}

export async function createResourceAccess(
  activation: NonNullable<ReturnType<typeof captureResourceAccess>>,
  ports: Ports,
  signal: AbortSignal,
) {
  const { management, registry } = activation;
  const { issuer, controls, model, auth, allows, pool, scope } = ports;
  const { modelId, manifestVersion } = scope;
  const policyRevision = createHash("sha256")
    .update(ports.version + "." + registry.combinedDigest)
    .digest("hex");
  const resources = await createManagedResources(
    management,
    {
      pool,
      scope: { ...scope, policyRevision },
      graph: model,
      actors: {
        verify: (actor, workspace, action, s) =>
          controls.verify(actor, workspace, "resource." + action, s),
        async authorize(actor, command, s) {
          const { resource, kind, manage } = command;
          if (kind === "initialize" || kind === "retire") {
            return auth.checkPermission(
              actor,
              resource.workspaceId,
              "resource." + kind,
              modelId,
              manifestVersion,
              async (operation) =>
                !!management.authorizeLifecycle &&
                (await allows(resource.workspaceId, operation)) &&
                (await management.authorizeLifecycle(actor, resource, kind, operation)) === true,
              s,
              undefined,
              { type: "resource_" + resource.type, id: resource.incarnation },
            );
          }
          if (!manage) return false;
          const decision = await check(
            actor,
            resource,
            manage,
            { incarnation: resource.incarnation },
            s,
          );
          return decision.allowed;
        },
        audit: (actor, event) =>
          controls.audit(
            actor,
            event.resource.workspaceId,
            event.action,
            event.stage,
            event.operationId,
            [event.resource.type, event.resource.id, event.resource.incarnation, event.status],
          ),
      },
    },
    signal,
  );
  const evaluator = createManagedPolicyEvaluator(registry, {
    resources,
    pool,
    model,
    scope: { productId: scope.productId, environment: scope.environment, issuer },
    allows,
  });
  async function check(
    actor: DecisionActor,
    ref: ResourceRef,
    permission: string,
    conditions: ResourceConditions,
    signal: AbortSignal,
    parent?: string,
    guardPrerequisite = false,
  ) {
    const { workspaceId, type, id } = ref;
    const digest = evaluator.digest(type, permission);
    if (!digest || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(id))
      throw new HeimdallError("invalid_argument");
    const { incarnation: expected } = conditions;
    if (
      expected !== undefined &&
      (typeof expected !== "string" || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(expected))
    )
      throw new HeimdallError("invalid_argument");
    const attributes = captureAttributes(conditions.attributes);
    let bindingDigest: string | undefined;
    const allowed = await auth.checkPermission(
      actor,
      workspaceId,
      type + "." + permission,
      modelId,
      manifestVersion,
      async (operation) => {
        if (!(await allows(workspaceId, operation))) return false;
        const { identity } = auth.verifiedActors(actor);
        const incarnation = await management.lookup(
          Object.freeze({ workspaceId, type, id }),
          operation,
        );
        if (incarnation === null || (expected !== undefined && expected !== incarnation))
          return false;
        if (typeof incarnation !== "string" || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(incarnation))
          throw new HeimdallError("unavailable");
        if (
          !(await auth.admitTarget(
            actor,
            { permission, resourceType: type, resourceId: incarnation },
            operation,
            guardPrerequisite,
          ))
        )
          return false;
        const decision = await evaluator.evaluate(
          workspaceId,
          type,
          { id, incarnation },
          permission,
          subjects(identity),
          attributes,
          operation,
        );
        if (!decision.allowed || decision.incarnation !== incarnation) return false;
        if (!decision.bindingDigest) throw new HeimdallError("unavailable");
        bindingDigest = decision.bindingDigest;
        return true;
      },
      signal,
      parent,
      { type: "resource_" + type, id: [id, expected ?? "", digest].join(".") },
      false,
      "composite",
    );
    return { allowed, ...(allowed && bindingDigest ? { bindingDigest } : {}) };
  }
  return Object.freeze({
    administration: resources.administration,
    check,
    async live(workspace: string, input: AuthorityCheck, s: AbortSignal) {
      const { resourceType: type, resourceId: incarnation, permission } = input.target;
      if (!type || !incarnation) return false;
      if (input.purpose !== "exercise")
        return (await resources.resolve(workspace, type, incarnation, s)) !== null;
      const result = await evaluator.evaluate(
        workspace,
        type,
        { incarnation },
        permission,
        subjects(input),
        undefined,
        s,
      );
      return result.allowed && result.incarnation === incarnation;
    },
  });
}
