import { HeimdallError } from "../errors.js";

const maxAdjustments = 32;
export const maxCustomPermissions = 24;
export const maxCustomRoles = 32;

type RolePermission = "required" | "forbidden" | { adjustable: true; default: boolean };
type WorkspaceRoleControls = {
  editPredefined: boolean;
  protectedPermissions?: string[];
  customRoles?: { enabled: boolean; allowedPermissions?: string[]; assignmentRoles?: string[] };
};
export type RoleManifest = {
  workspaceRoleControls?: WorkspaceRoleControls;
  rolePolicy?: Record<string, Record<string, RolePermission>>;
};
type Manifest = RoleManifest & {
  roles: Record<string, string[]>;
  permissions: string[];
  ownerRole: string;
};
export type RolePolicyMapping = {
  adjustments: Record<
    string,
    Record<string, { relation: string; assignment: string; default: boolean }>
  >;
  customPermissions: Record<string, string>;
  assignmentRoles: string[];
};

export function compileRolePolicy(
  manifest: Manifest,
  roles: Record<string, { assignment: string }>,
) {
  const controls = manifest.workspaceRoleControls;
  const fixed = new Map<string, string[]>();
  if (!controls) {
    if (manifest.rolePolicy) throw new HeimdallError("invalid_argument");
    return { fixed, mapping: undefined };
  }

  const known = new Set(manifest.permissions);
  const protectedPermissions = new Set(controls.protectedPermissions);
  const custom = controls.customRoles;
  const customPermissions = custom?.allowedPermissions ?? [];
  const assignmentRoles = custom?.assignmentRoles ?? [];
  if (
    [...protectedPermissions].some((p) => !known.has(p)) ||
    customPermissions.length > maxCustomPermissions ||
    customPermissions.some((p) => !known.has(p) || protectedPermissions.has(p)) ||
    assignmentRoles.some((role) => !Object.hasOwn(roles, role)) ||
    (custom?.enabled
      ? !customPermissions.length || !assignmentRoles.length
      : !!(customPermissions.length || assignmentRoles.length))
  )
    throw new HeimdallError("invalid_argument");

  const mapping: RolePolicyMapping = {
    adjustments: {},
    customPermissions: Object.fromEntries(
      [...customPermissions].sort().map((p, i) => [p, `cp_${i}`]),
    ),
    assignmentRoles: [...assignmentRoles].sort(),
  };
  let ordinal = 0;
  for (const [role, policy] of Object.entries(manifest.rolePolicy ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    if (!Object.hasOwn(roles, role) || role === manifest.ownerRole)
      throw new HeimdallError("invalid_argument");
    const baseline = manifest.roles[role]!;
    const additions: string[] = [];
    const adjustments: RolePolicyMapping["adjustments"][string] = {};
    for (const p of Object.keys(policy).sort()) {
      const rule = policy[p]!;
      if (!known.has(p) || baseline.includes(p)) throw new HeimdallError("invalid_argument");
      if (rule === "required") additions.push(p);
      if (typeof rule !== "object") continue;
      if (protectedPermissions.has(p) || ordinal >= maxAdjustments)
        throw new HeimdallError("invalid_argument");
      const index = ordinal++;
      if (controls.editPredefined) {
        adjustments[p] = {
          relation: `ap_${index}`,
          assignment: roles[role]!.assignment,
          default: rule.default,
        };
      } else if (rule.default) additions.push(p);
    }
    fixed.set(role, additions);
    if (Object.keys(adjustments).length) mapping.adjustments[role] = adjustments;
  }
  return { fixed, mapping };
}
