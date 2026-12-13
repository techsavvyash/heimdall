import { createHash } from "node:crypto";
import { HeimdallError } from "./errors.js";
import { validateManifestBinding } from "./manifest.js";
import { compileRolePolicy } from "./rolepolicy/compile.js";

type Manifest = Parameters<typeof validateManifestBinding>[0];
type Binding = Parameters<typeof validateManifestBinding>[1];
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const ref = (relation: string): Json => ({ computedUserset: { relation } });
const union = (grants: Json[]): Json =>
  grants.length === 0
    ? { difference: { base: ref("member"), subtract: ref("member") } }
    : grants.length === 1
      ? grants[0]!
      : { union: { child: grants } };
const intersect = (left: Json, right: Json): Json => ({ intersection: { child: [left, right] } });
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

function compileResources(manifest: Manifest, workspace: Record<string, string>) {
  const definitions: Json[] = [];
  const resources: Record<
    string,
    {
      type: string;
      relations: Record<
        string,
        { assignment: string; manage: string; kind: "user" | "workspace_members" }
      >;
      permissions: Record<string, string>;
    }
  > = {};
  const fromParent = (relation: string): Json => ({
    tupleToUserset: { tupleset: { relation: "parent" }, computedUserset: { relation } },
  });
  for (const name of Object.keys(manifest.resources ?? {}).sort()) {
    const resource = manifest.resources![name]!;
    const mapping = {
      type: `resource_${name}`,
      relations: {} as (typeof resources)[string]["relations"],
      permissions: {} as Record<string, string>,
    };
    const relations: Record<string, Json> = { parent: { this: {} } };
    const metadata: Record<string, Json> = {
      parent: { directly_related_user_types: [{ type: "workspace" }] },
    };
    Object.keys(resource.permissions)
      .sort()
      .forEach((permission, i) => {
        mapping.permissions[permission] = `p_${i}`;
      });
    Object.keys(resource.relations)
      .sort()
      .forEach((name, i) => {
        const { kind, manage } = resource.relations[name]!;
        const assignment = `r_${i}`;
        const management = `m_${i}`;
        mapping.relations[name] = { assignment, manage: management, kind };
        relations[assignment] = { this: {} };
        relations[management] = ref(mapping.permissions[manage]!);
        metadata[assignment] = {
          directly_related_user_types: [
            kind === "user" ? { type: "user" } : { type: "workspace", relation: "member" },
          ],
        };
      });
    for (const [name, permission] of Object.entries(mapping.permissions)) {
      const groups = resource.permissions[name]!.map((terms) => [...terms].sort().join(",")).sort();
      const alternatives = groups.map((group) => {
        const children = group
          .split(",")
          .map((term) =>
            term.startsWith("relation:")
              ? ref(mapping.relations[term.slice(9)]!.assignment)
              : fromParent(workspace[term.slice(10)]!),
          );
        return children.length === 1 ? children[0]! : { intersection: { child: children } };
      });
      relations[permission] = intersect(fromParent("member"), union(alternatives));
    }
    definitions.push({ type: mapping.type, relations, metadata: { relations: metadata } });
    resources[name] = mapping;
  }
  return { definitions, resources };
}

// Internal compiler: structural manifest validation must precede this call.
// Relation ordinals are bound to this exact model/manifest, never inferred at request time.
export function compileTenantModel(manifest: Manifest, binding: Binding) {
  validateManifestBinding(manifest, binding);
  const roles: Record<string, { assignment: string; effective: string; delegate: string }> = {};
  const permissions: Record<string, string> = {};
  const relations: Record<string, Json> = { member: { this: {} } };
  const metadata: Record<string, Json> = {
    member: { directly_related_user_types: [{ type: "user" }] },
  };
  Object.keys(manifest.roles)
    .sort()
    .forEach((role, index) => {
      const assignment = `r_${index}`;
      const effective = `e_${index}`;
      roles[role] = { assignment, effective, delegate: `d_${index}` };
      relations[assignment] = { this: {} };
      metadata[assignment] = { directly_related_user_types: [{ type: "user" }] };
      relations[effective] = intersect(ref("member"), ref(assignment));
    });
  const { fixed, mapping } = compileRolePolicy(manifest, roles);
  const customTypes: Json[] = Object.keys(mapping?.customPermissions ?? {}).length
    ? [
        {
          type: "workspace_role",
          relations: { member: { this: {} } },
          metadata: {
            relations: {
              member: {
                directly_related_user_types: [{ type: "role_membership", relation: "identity" }],
              },
            },
          },
        },
        {
          type: "role_membership",
          relations: { identity: { this: {} } },
          metadata: {
            relations: { identity: { directly_related_user_types: [{ type: "user" }] } },
          },
        },
      ]
    : [];
  [...manifest.permissions].sort().forEach((permission, index) => {
    const relation = `p_${index}`;
    permissions[permission] = relation;
    const grants = Object.keys(roles)
      .filter(
        (role) =>
          manifest.roles[role]!.includes(permission) || fixed.get(role)?.includes(permission),
      )
      .map((role) => ref(roles[role]!.assignment));
    for (const role of Object.keys(roles)) {
      if (!Object.hasOwn(mapping?.adjustments ?? {}, role)) continue;
      const adjustable = mapping!.adjustments[role]!;
      if (!Object.hasOwn(adjustable, permission)) continue;
      const adjustment = adjustable[permission]!;
      relations[adjustment.relation] = { this: {} };
      metadata[adjustment.relation] = {
        directly_related_user_types: [{ type: "workspace", relation: adjustment.assignment }],
      };
      grants.push(ref(adjustment.relation));
    }
    if (Object.hasOwn(mapping?.customPermissions ?? {}, permission)) {
      const custom = mapping!.customPermissions[permission]!;
      relations[custom] = { this: {} };
      metadata[custom] = {
        directly_related_user_types: [{ type: "workspace_role", relation: "member" }],
      };
      grants.push(ref(custom));
    }
    relations[relation] = intersect(ref("member"), union(grants));
  });
  for (const target of Object.keys(roles)) {
    const grants =
      target === manifest.ownerRole
        ? []
        : Object.keys(roles)
            .filter(
              (actor) =>
                Object.hasOwn(manifest.delegation, actor) &&
                manifest.delegation[actor]!.includes(target),
            )
            .map((actor) => ref(roles[actor]!.assignment));
    relations[roles[target]!.delegate] = intersect(ref("member"), union(grants));
  }

  const { definitions, resources } = compileResources(manifest, permissions);
  const model: Json = {
    schema_version: "1.1",
    type_definitions: [
      { type: "user" },
      { type: "workspace", relations, metadata: { relations: metadata } },
      ...definitions,
      ...customTypes,
    ],
  };
  const modelHash = createHash("sha256").update(canonical(model)).digest("hex");
  return {
    model,
    modelHash,
    roles,
    permissions,
    ...(manifest.resources ? { resources } : {}),
    ...(mapping ? { rolePolicy: mapping } : {}),
  };
}

// This resolves a declared name, not actor authorization. The delegate relation
// must be checked with fresh membership before any audited mutation is dispatched.
export function roleRelations(model: ReturnType<typeof compileTenantModel>, role: string) {
  if (!Object.hasOwn(model.roles, role)) throw new HeimdallError("invalid_argument");
  return model.roles[role]!;
}
