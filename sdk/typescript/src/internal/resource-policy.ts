import {
  parsePolicyJSON,
  type AttributeResolver,
  type CompiledPolicy,
  type PolicyDecision,
  type PolicyDocument,
  type PolicyEvaluation,
} from "../policy.js";
import type { validateManifestBinding } from "./manifest.js";
import { invalid, record } from "./policy/value.js";

type Manifest = Pick<
  Parameters<typeof validateManifestBinding>[0],
  "permissions" | "resources" | "roles"
>;

export type ResourcePolicyOptions = Readonly<
  Record<
    string,
    {
      readonly policy: CompiledPolicy;
      readonly resolvers?: Readonly<Record<string, AttributeResolver>>;
    }
  >
>;

type ActivePolicy = {
  readonly digest: string;
  evaluate(
    action: string,
    input: Omit<PolicyEvaluation, "resolvers">,
  ): Promise<PolicyDecision & { readonly policyDigest: string }>;
};

export function createResourcePolicyRegistry(
  manifest: Manifest,
  options: ResourcePolicyOptions = {},
) {
  record(options);
  const active = new Map<string, ActivePolicy>();
  for (const [kind, config] of Object.entries(options)) {
    const resources = manifest.resources ?? {};
    const resource = Object.hasOwn(resources, kind) ? resources[kind] : undefined;
    if (!resource || !config?.policy) return invalid();
    const actions = Object.keys(resource.permissions);
    const compiled = parsePolicyJSON(config.policy.canonicalJSON, {
      actions,
      workspacePermissions: manifest.permissions,
      roles: Object.keys(manifest.roles),
      relations: Object.keys(resource.relations),
    });
    if (
      compiled.digest !== config.policy.digest ||
      actions.some((action) => !compiled.hasAction(action))
    )
      return invalid();
    // The canonical body is already validated. Lookups can only be registered
    // for paths that have explicitly delegated their source to a resolver.
    const { attributes } = JSON.parse(compiled.canonicalJSON) as PolicyDocument;
    const resolvers = Object.freeze(
      Object.fromEntries(
        Object.entries(record(config.resolvers ?? {})).map(([path, resolve]) => {
          if (typeof resolve !== "function" || attributes[path]?.source !== "resolver")
            return invalid();
          return [path, resolve as AttributeResolver] as const;
        }),
      ),
    );
    active.set(
      kind,
      Object.freeze({
        digest: compiled.digest,
        async evaluate(action: string, input: Omit<PolicyEvaluation, "resolvers">) {
          if (input.scope.resourceType !== kind) return invalid();
          const decision = await compiled.evaluateBound(action, { ...input, resolvers });
          return { ...decision, policyDigest: compiled.digest };
        },
      }),
    );
  }
  return Object.freeze({ get: (kind: string) => active.get(kind) });
}
