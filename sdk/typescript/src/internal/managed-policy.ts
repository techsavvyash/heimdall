import type { Pool } from "pg";
import {
  allOf,
  anyOf,
  compilePolicy,
  relation,
  workspace,
  type Expression,
  type PolicyEvaluation,
  type PolicySubject,
} from "../policy.js";
import { auditDigest } from "./audit-receipts.js";
import { checkCancellation, HeimdallError, redactError } from "./errors.js";
import { encodeIdentity } from "./identity-encoding.js";
import type { PinnedModel } from "./model-binding.js";
import { invalid, record } from "./policy/value.js";
import { readMembershipGeneration } from "./postgres/membership-generations.js";
import { createResourcePolicyRegistry, type ResourcePolicyOptions } from "./resource-policy.js";
import type { createManagedResources } from "./resource-runtime.js";
import { generation, timestamp, token, validRef } from "./resources/state.js";
import type { ResourceRef } from "./resources/types.js";
import type { compileTenantModel } from "./tenant-model.js";

type Manifest = Parameters<typeof compileTenantModel>[0];
type Input = Omit<PolicyEvaluation, "resolvers">;
type Active = {
  digest: string;
  has(action: string): boolean;
  evaluate(action: string, input: Input): Promise<{ allowed: boolean; bindingDigest: string }>;
};
type Captured = ReturnType<typeof captureManagedPolicies>;
type Options = {
  scope: { productId: string; environment: string; issuer: string };
  resources: Pick<Awaited<ReturnType<typeof createManagedResources>>, "evaluate" | "resolve">;
  pool: Pool;
  model: Pick<PinnedModel, "check" | "checkRole" | "checkMembership">;
  allows(workspaceId: string, signal: AbortSignal): Promise<boolean>;
};
type Target = { readonly id?: string; readonly incarnation?: string };
type Subjects = Pick<PolicyEvaluation, "actor" | "authority" | "initiator">;
type Decision = {
  readonly allowed: boolean;
  readonly policyDigest: string;
  readonly bindingDigest?: string;
  readonly incarnation?: string;
};

function manifestRule(alternatives: string[][]): Expression {
  // The v1 graph compiler sorts the same unordered terms and alternatives.
  const groups = alternatives.map((terms) => [...terms].sort().join(",")).sort();
  return anyOf(
    ...groups.map((group) =>
      allOf(
        ...group.split(",").map((term) => {
          if (term.startsWith("workspace:")) return workspace(term.slice(10));
          if (term.startsWith("relation:")) return relation(term.slice(9));
          return invalid();
        }),
      ),
    ),
  );
}

// Capture the manifest and product policy references before runtime I/O.
export function captureManagedPolicies(manifest: Manifest, overrides?: ResourcePolicyOptions) {
  const configured = createResourcePolicyRegistry(manifest, overrides);
  const active = new Map<string, Active>();
  const kinds = Object.keys(manifest.resources ?? {}).sort();
  for (const kind of kinds) {
    const resource = manifest.resources![kind]!;
    const actions = Object.keys(resource.permissions);
    const fallback = compilePolicy(
      {
        schemaVersion: 1,
        attributes: {},
        permissions: Object.fromEntries(
          Object.entries(resource.permissions).map(([name, alternatives]) => [
            name,
            manifestRule(alternatives),
          ]),
        ),
      },
      {
        actions,
        workspacePermissions: manifest.permissions,
        roles: Object.keys(manifest.roles),
        relations: Object.keys(resource.relations),
      },
    );
    const explicit = configured.get(kind);
    const declared = new Set(actions);
    active.set(
      kind,
      Object.freeze({
        digest: explicit?.digest ?? fallback.digest,
        has: (action: string) => declared.has(action),
        evaluate: explicit ? explicit.evaluate : fallback.evaluateBound,
      }),
    );
  }
  const combinedDigest = auditDigest({
    domain: "heimdall.managed-policy.registry.v1",
    policies: kinds.map((kind) => [kind, active.get(kind)!.digest]),
  });
  const select = (kind: string, action: string) => {
    const policy = active.get(kind);
    return policy?.has(action) ? policy : undefined;
  };
  return Object.freeze({
    combinedDigest,
    productId: manifest.productId,
    digest: (kind: string, action: string) => select(kind, action)?.digest,
    select,
  });
}

function unavailable(): never {
  throw new HeimdallError("unavailable");
}

async function live<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  checkCancellation(signal);
  try {
    const answer = await read();
    checkCancellation(signal);
    return answer;
  } catch (error) {
    checkCancellation(signal);
    if (error instanceof HeimdallError) throw redactError(error);
    if (error instanceof DOMException && error.name === "AbortError")
      throw new HeimdallError("cancelled");
    if (error instanceof DOMException && error.name === "TimeoutError")
      throw new HeimdallError("deadline_exceeded");
    return unavailable();
  }
}

function confirmed(value: unknown): boolean {
  return typeof value === "boolean" ? value : unavailable();
}

function captureSubjects(input: Subjects, issuer: string) {
  if (!input) throw new HeimdallError("unauthenticated");
  const convert = (subject: PolicySubject) => {
    const { kind, id } = subject ?? {};
    if (
      (kind !== "human" && kind !== "agent") ||
      typeof id !== "string" ||
      id.includes("\0") ||
      (kind === "agent"
        ? !/^heimdall_agent_[a-f0-9]{32}(?![\s\S])/.test(id)
        : id.startsWith("heimdall_agent_"))
    )
      throw new HeimdallError("unauthenticated");
    return { subject: Object.freeze({ kind, id }), user: encodeIdentity(issuer, id) };
  };
  return {
    actor: convert(input.actor),
    authority: convert(input.authority),
    ...(input.initiator === undefined ? {} : { initiator: convert(input.initiator) }),
  };
}

export function captureAttributes(attributes: Readonly<Record<string, unknown>> | undefined) {
  if (attributes === undefined) return {};
  return Object.fromEntries(
    Object.entries(record(attributes)).map(([key, value]) => [
      key,
      Array.isArray(value) ? [...value] : value,
    ]),
  );
}

export function createManagedPolicyEvaluator(registry: Captured, options: Options) {
  const { productId, environment, issuer } = options.scope;
  const { resources, pool, model, allows } = options;
  if (
    registry.productId !== productId ||
    !token(productId, 64) ||
    !token(environment, 64) ||
    typeof issuer !== "string" ||
    issuer.includes("\0") ||
    typeof pool?.connect !== "function" ||
    [
      resources?.evaluate,
      resources?.resolve,
      model?.check,
      model?.checkRole,
      model?.checkMembership,
      allows,
    ].some((callback) => typeof callback !== "function")
  )
    return invalid();
  encodeIdentity(issuer, "configured");

  return Object.freeze({
    digest: registry.digest,
    async evaluate(
      workspaceId: string,
      kind: string,
      target: Target,
      action: string,
      subjects: Subjects,
      attributes: Readonly<Record<string, unknown>> | undefined,
      signal: AbortSignal,
    ): Promise<Decision> {
      const policy = registry.select(kind, action);
      const { id, incarnation } = target ?? {};
      if (
        !policy ||
        (id === undefined && incarnation === undefined) ||
        (id !== undefined && !validRef({ workspaceId, type: kind, id })) ||
        (incarnation !== undefined && !validRef({ workspaceId, type: kind, id: incarnation }))
      )
        return invalid();
      const members = captureSubjects(subjects, issuer);
      const facts = captureAttributes(attributes);
      const denied = { allowed: false, policyDigest: policy.digest };
      if (!confirmed(await live(signal, () => allows(workspaceId, signal)))) return denied;
      const unique = new Set(Object.values(members).map(({ user }) => user));
      const generations = new Map<string, number>();
      async function readMember(user: string) {
        const current = await live(signal, () =>
          readMembershipGeneration(
            pool,
            { productId, environment, workspaceId, principal: user },
            signal,
          ),
        );
        if (current === 0) return 0;
        if (!generation(current)) return unavailable();
        return confirmed(await live(signal, () => model.checkMembership(user, workspaceId, signal)))
          ? current
          : 0;
      }
      for (const user of unique) {
        const current = await readMember(user);
        if (!current) return denied;
        generations.set(user, current);
      }
      const ref: ResourceRef | null =
        id === undefined
          ? await live(signal, () => resources.resolve(workspaceId, kind, incarnation!, signal))
          : { workspaceId, type: kind, id };
      if (ref === null) return denied;
      if (ref.workspaceId !== workspaceId || ref.type !== kind || !validRef(ref))
        return unavailable();
      let decision: Decision | undefined;
      const allowed = await live(signal, () =>
        resources.evaluate(
          ref,
          async (consult) => {
            const actual = consult.resource;
            if (
              actual.workspaceId !== workspaceId ||
              actual.type !== kind ||
              actual.id !== ref.id ||
              !token(actual.incarnation) ||
              !timestamp(consult.nowMillis)
            )
              return unavailable();
            if (incarnation !== undefined && incarnation !== actual.incarnation) return false;
            const result = await policy.evaluate(action, {
              scope: {
                productId,
                environment,
                workspaceId,
                resourceType: kind,
                resourceId: ref.id,
                resourceIncarnation: actual.incarnation,
              },
              actor: members.actor.subject,
              authority: members.authority.subject,
              ...(members.initiator === undefined ? {} : { initiator: members.initiator.subject }),
              attributes: facts,
              now: () => consult.nowMillis,
              signal,
              async check(check, operation) {
                const selected = members[check.subjectKind];
                if (
                  !selected ||
                  selected.subject.id !== check.subject.id ||
                  selected.subject.kind !== check.subject.kind
                )
                  return unavailable();
                switch (check.kind) {
                  case "workspace":
                    return confirmed(
                      await live(operation, () =>
                        model.check(selected.user, workspaceId, check.name, operation),
                      ),
                    );
                  case "role":
                    return confirmed(
                      await live(operation, () =>
                        model.checkRole(selected.user, workspaceId, check.name, operation),
                      ),
                    );
                  case "relation":
                    // Only explicitly recorded creator history survives a new membership generation.
                    return consult.relation(
                      check.name,
                      selected.user,
                      generations.get(selected.user)!,
                      check.historical && consult.creatorRelation === check.name,
                    );
                }
              },
            });
            if (result.allowed) {
              for (const user of unique) {
                if ((await readMember(user)) !== generations.get(user)) return false;
              }
            }
            const memberships = Object.fromEntries(
              Object.entries(members).map(([key, { user }]) => [key, generations.get(user)!]),
            );
            decision = {
              allowed: result.allowed,
              policyDigest: policy.digest,
              incarnation: actual.incarnation,
              bindingDigest: auditDigest({
                domain: "heimdall.managed-policy.binding.v1",
                binding: result.bindingDigest,
                memberships,
              }),
            };
            return result.allowed;
          },
          signal,
        ),
      );
      if (!confirmed(allowed)) return decision?.allowed === false ? decision : denied;
      if (decision?.allowed !== true) return unavailable();
      return decision;
    },
  });
}
