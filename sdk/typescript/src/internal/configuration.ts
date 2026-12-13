import { compileTenantModel } from "./tenant-model.js";
import { validateEndpoint, validateOpenFGAEndpoint, validClientId } from "./endpoints.js";
import { HeimdallError } from "./errors.js";
import { maxCustomPermissions } from "./rolepolicy/compile.js";

type Obj = Record<string, unknown>;
const invalid = (): never => {
  throw new HeimdallError("invalid_argument");
};
function object(value: unknown): Obj {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Obj;
}
function fields(value: unknown, required: string[], optional: string[] = []): Obj {
  const v = object(value);
  if (
    required.some((k) => !Object.hasOwn(v, k)) ||
    Object.keys(v).some((k) => !required.includes(k) && !optional.includes(k))
  )
    invalid();
  return v;
}
function string(value: unknown, max: number, pattern?: RegExp): string {
  if (
    typeof value !== "string" ||
    !value.isWellFormed() ||
    [...value].length < 1 ||
    [...value].length > max ||
    (pattern && !pattern.test(value))
  )
    return invalid();
  return value;
}
const slug = /^[a-z][a-z0-9_-]*(?![\s\S])/;
const role = /^[a-z][a-z0-9_]*(?![\s\S])/;
const permission = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*(?![\s\S])/;
const token = /^[A-Za-z0-9_-]+(?![\s\S])/;
function version(v: unknown) {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 2147483647) invalid();
}
function profile(v: Obj): "production" | "loopback" {
  if (!Object.hasOwn(v, "transportProfile")) return "production";
  if (v.transportProfile !== "production" && v.transportProfile !== "loopback") return invalid();
  return v.transportProfile;
}
function list(value: unknown, min: number, max: number, check: (value: unknown) => void) {
  if (
    !Array.isArray(value) ||
    value.length < min ||
    value.length > max ||
    new Set(value).size !== value.length
  )
    invalid();
  for (const item of value as unknown[]) check(item);
}
function entries(value: unknown, min: number, max: number, pattern: RegExp) {
  const v = object(value);
  const entries = Object.entries(v);
  if (entries.length < min || entries.length > max) invalid();
  for (const [name] of entries) string(name, 64, pattern);
  return entries;
}
type DeploymentConfig = {
  schemaVersion: 1;
  productId: string;
  environment: string;
  issuer: string;
  audience: string;
  clientId: string;
  zitadelProjectId: string;
  clientKey: string;
  manifestVersion: number;
  openfga: { url: string; storeId: string; modelId: string; privateHttpOrigin?: string };
  transportProfile?: "production" | "loopback";
};
export function validateDeploymentShape(value: unknown): void {
  const c = fields(
    value,
    [
      "schemaVersion",
      "productId",
      "environment",
      "issuer",
      "audience",
      "clientId",
      "zitadelProjectId",
      "clientKey",
      "manifestVersion",
      "openfga",
    ],
    ["transportProfile"],
  );
  if (c.schemaVersion !== 1) invalid();
  for (const key of ["productId", "environment", "clientKey"]) string(c[key], 64, slug);
  if (!validClientId(c.clientId)) invalid();
  string(c.zitadelProjectId, 128, token);
  string(c.audience, 2048);
  version(c.manifestVersion);
  const p = profile(c);
  validateEndpoint(string(c.issuer, 2048), p);
  const f = fields(c.openfga, ["url", "storeId", "modelId"], ["privateHttpOrigin"]);
  const origin = Object.hasOwn(f, "privateHttpOrigin")
    ? string(f.privateHttpOrigin, 2048)
    : undefined;
  validateOpenFGAEndpoint(string(f.url, 2048), p, origin);
  string(f.storeId, 128, token);
  string(f.modelId, 128, token);
}
export function validateManifestShape(value: unknown): void {
  const m = fields(
    value,
    [
      "schemaVersion",
      "productId",
      "version",
      "clients",
      "permissions",
      "roles",
      "ownerRole",
      "delegation",
    ],
    ["resources", "multipleOwners", "workspaceRoleControls", "rolePolicy"],
  );
  if (
    m.schemaVersion !== 1 ||
    (Object.hasOwn(m, "multipleOwners") && typeof m.multipleOwners !== "boolean")
  )
    invalid();
  string(m.productId, 64, slug);
  version(m.version);
  string(m.ownerRole, 64, role);
  for (const [, value] of entries(m.clients, 1, 32, slug)) {
    const client = fields(value, ["redirectUris"], ["transportProfile"]);
    const p = profile(client);
    list(client.redirectUris, 1, 32, (uri) => {
      const s = string(uri, 2048);
      validateEndpoint(s, p);
      if (!/^https?:\/\/[^/]+\//.test(s)) invalid();
    });
  }
  const checkPermission = (v: unknown) => {
    string(v, 128, permission);
  };
  list(m.permissions, 1, 256, checkPermission);
  for (const [, value] of entries(m.roles, 1, 128, role)) list(value, 0, 256, checkPermission);
  for (const [, value] of entries(m.delegation, 0, 128, role))
    list(value, 0, 128, (v) => {
      string(v, 64, role);
    });
  if (Object.hasOwn(m, "workspaceRoleControls")) {
    const controls = fields(
      m.workspaceRoleControls,
      ["editPredefined"],
      ["customRoles", "protectedPermissions"],
    );
    if (typeof controls.editPredefined !== "boolean") invalid();
    if (Object.hasOwn(controls, "protectedPermissions"))
      list(controls.protectedPermissions, 0, 256, checkPermission);
    if (Object.hasOwn(controls, "customRoles")) {
      const custom = fields(
        controls.customRoles,
        ["enabled"],
        ["allowedPermissions", "assignmentRoles"],
      );
      if (typeof custom.enabled !== "boolean") invalid();
      if (Object.hasOwn(custom, "allowedPermissions"))
        list(custom.allowedPermissions, 0, maxCustomPermissions, checkPermission);
      if (Object.hasOwn(custom, "assignmentRoles"))
        list(custom.assignmentRoles, 0, 128, (r) => {
          string(r, 64, role);
        });
    }
  }
  if (Object.hasOwn(m, "rolePolicy")) {
    for (const [, raw] of entries(m.rolePolicy, 0, 128, role)) {
      const policies = Object.entries(object(raw));
      if (policies.length > 256) invalid();
      for (const [name, raw] of policies) {
        checkPermission(name);
        if (raw === "required" || raw === "forbidden") continue;
        const rule = fields(raw, ["adjustable", "default"]);
        if (rule.adjustable !== true || typeof rule.default !== "boolean") invalid();
      }
    }
  }
  if (Object.hasOwn(m, "resources")) {
    for (const [name, value] of entries(m.resources, 1, 16, role)) {
      string(name, 48, role);
      const resource = fields(value, ["relations", "permissions"]);
      for (const [name, value] of entries(resource.relations, 0, 32, role)) {
        string(name, 64, role);
        const relation = fields(value, ["kind", "manage"]);
        if (relation.kind !== "user" && relation.kind !== "workspace_members") invalid();
        string(relation.manage, 64, role);
      }
      for (const [name, value] of entries(resource.permissions, 1, 32, role)) {
        string(name, 64, role);
        if (!Array.isArray(value) || value.length < 1 || value.length > 16) invalid();
        for (const terms of value as unknown[]) {
          list(terms, 1, 8, (term) => {
            const text = string(term, 138);
            if (text.startsWith("relation:")) string(text.slice(9), 64, role);
            else if (text.startsWith("workspace:")) string(text.slice(10), 128, permission);
            else invalid();
          });
        }
      }
    }
  }
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
// Installed SDKs do not depend on checkout paths.
function parseJSON(value: string): unknown {
  if (typeof value !== "string" || !value.isWellFormed() || Buffer.byteLength(value) > 1048576)
    return invalid();
  try {
    return JSON.parse(value);
  } catch {
    return invalid();
  }
}

export function parseManifest(manifestJSON: string) {
  const manifest = parseJSON(manifestJSON);
  validateManifestShape(manifest);
  return manifest as Parameters<typeof compileTenantModel>[0];
}

export function parseDeployment(configJSON: string, manifestJSON: string) {
  try {
    const config = parseJSON(configJSON);
    validateDeploymentShape(config);
    const c = config as DeploymentConfig;
    const manifest = parseManifest(manifestJSON);
    const artifact = compileTenantModel(manifest, c);
    return freeze({ config: c, manifest, artifact });
  } catch {
    throw new HeimdallError("invalid_argument");
  }
}
