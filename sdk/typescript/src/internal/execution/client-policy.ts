import { applicationScope } from "../scopes.js";
import { validClientId } from "../endpoints.js";
import { HeimdallError } from "../errors.js";
export type Kind = "human" | "agent";
export type Mode = "independent" | "delegated" | "instructed";
const controls = new Set([
  "roles.list",
  "role_policy.read",
  "role_policy.set",
  "role_policy.create",
  "role_policy.update",
  "role_policy.retire",
  "role_policy.assign",
  "role_policy.unassign",
  "role_policy.initialize",
  "role_policy.preview",
  "role_policy.recover",
  "role_policy.migrate",
  "resource.initialize",
  "resource.retire",
  "resource.grant",
  "resource.revoke",
  "resource.recover",
  "resources.list",
  "workspaces.list",
  "workspace.member",
  "membership.list",
  "membership.import",
  "membership.add_member",
  "membership.assign_roles",
  "membership.remove_member",
  "ownership.transfer",
  "ownership.grant_owner",
  "ownership.revoke_owner",
  "ownership.remove_owner",
  "ownership.import_owner",
  "invitation.issue",
  "invitation.accept",
  "workspace.create",
  "workspace.operation.read",
  "workspace.operation.resume",
  "workspace.suspend",
  "workspace.resume",
  "workspace.retire",
  "sessions.list",
  "sessions.revoke",
  "sessions.revoke_all",
  "sessions.revoke_by_client",
  "sessions.retry_provider_cleanup",
  "agents.register",
  "agents.add_credential",
  "agents.rotate_credential",
  "agents.revoke_credential",
  "agents.disable",
  "agents.status",
  "agents.retry_cleanup",
  "managed.export.workspaces",
  "managed.export.operations",
  "audit.retention.retire",
  "audit.hold.administrative.acquire",
  "audit.hold.administrative.release",
  "audit.hold.retry.acquire",
  "audit.hold.retry.release",
]);

export type ClientRule = Readonly<{
  permission: string;
  resourceType?: string;
  /** Also require this exact granted application scope on a direct human client. */
  requiredScope?: string;
  /** Separate workspace permission required to confer this exact action. */
  delegateWith?: string;
  /** Separate workspace permission required to ask another identity to act. */
  requestWith?: string;
  /** Optional workspace permission required on the intended recipient. */
  recipientWith?: string;
}>;
export type ClientPolicy = Readonly<{
  clientId: string;
  principals: readonly Kind[];
  modes: readonly Mode[];
  allGranted?: boolean;
  permissions?: readonly ClientRule[];
  administration?: readonly string[];
}>;
type Compiled = {
  all: boolean;
  principals: Set<Kind>;
  modes: Set<Mode>;
  rules: Map<string, ClientRule>;
  administration: Set<string>;
};
function bad(): never {
  throw new HeimdallError("invalid_argument");
}
function entries<T extends string>(values: readonly T[], valid: (v: T) => boolean, empty = false) {
  if (!Array.isArray(values) || (!empty && values.length === 0) || values.length > 1024) bad();
  const result = new Set<T>();
  for (const value of values as readonly T[]) {
    if (typeof value !== "string" || !valid(value) || result.has(value)) bad();
    result.add(value);
  }
  return result;
}
const key = (permission: string, type?: string) => JSON.stringify([type ?? null, permission]);
export type Catalog = (permission: string, resourceType?: string) => boolean;
// Configuration is copied once. The mapping never gives a client a graph grant.
export class ClientRegistry {
  readonly #clients = new Map<string, Compiled>();
  readonly #known: Catalog;
  constructor(clients: readonly ClientPolicy[], known: Catalog) {
    if (
      !Array.isArray(clients) ||
      !clients.length ||
      clients.length > 128 ||
      typeof known !== "function"
    )
      bad();
    this.#known = known;
    for (const input of clients) {
      if (
        !input ||
        typeof input !== "object" ||
        Object.keys(input).some(
          (k) =>
            ![
              "clientId",
              "principals",
              "modes",
              "allGranted",
              "permissions",
              "administration",
            ].includes(k),
        ) ||
        !validClientId(input.clientId) ||
        this.#clients.has(input.clientId) ||
        (input.allGranted !== undefined && typeof input.allGranted !== "boolean") ||
        (input.permissions !== undefined &&
          (!Array.isArray(input.permissions) || input.permissions.length > 1024))
      )
        bad();
      const principals = entries<Kind>(input.principals, (v) => v === "human" || v === "agent");
      const modes = entries<Mode>(input.modes, (v) =>
        ["independent", "delegated", "instructed"].includes(v),
      );
      const administration = entries<string>(
        input.administration === undefined ? [] : input.administration,
        (v) => controls.has(v),
        true,
      );
      if (administration.size && (!principals.has("human") || !modes.has("independent"))) bad();
      const rules = new Map<string, ClientRule>();
      for (const rule of input.permissions ?? []) {
        if (
          !rule ||
          typeof rule !== "object" ||
          Object.keys(rule).some(
            (k) =>
              ![
                "permission",
                "resourceType",
                "requiredScope",
                "delegateWith",
                "requestWith",
                "recipientWith",
              ].includes(k),
          ) ||
          typeof rule.permission !== "string" ||
          (rule.resourceType !== undefined &&
            (typeof rule.resourceType !== "string" || !rule.resourceType)) ||
          !known(rule.permission, rule.resourceType) ||
          (rule.requiredScope !== undefined &&
            (!applicationScope(rule.requiredScope) ||
              input.allGranted ||
              principals.size !== 1 ||
              !principals.has("human") ||
              modes.size !== 1 ||
              !modes.has("independent") ||
              rule.delegateWith !== undefined ||
              rule.requestWith !== undefined ||
              rule.recipientWith !== undefined)) ||
          [rule.delegateWith, rule.requestWith, rule.recipientWith].some(
            (v) => v !== undefined && (typeof v !== "string" || !known(v)),
          )
        )
          bad();
        const id = key(rule.permission, rule.resourceType);
        if (rules.has(id)) bad();
        rules.set(id, Object.freeze({ ...rule }));
      }
      this.#clients.set(input.clientId, {
        principals,
        modes,
        administration,
        rules,
        all: input.allGranted === true,
      });
    }
  }
  clientsFor(kind: Kind) {
    return Array.from(this.#clients)
      .filter(([, c]) => c.principals.has(kind))
      .map(([id]) => id)
      .sort();
  }
  accepts(id: string, kind: Kind, mode?: Mode) {
    const c = this.#clients.get(id);
    return !!c && c.principals.has(kind) && (!mode || c.modes.has(mode));
  }
  control(id: string, op: string) {
    return (
      this.#clients.get(id)?.administration.has(op.startsWith("role.") ? "roles.list" : op) === true
    );
  }
  rule(
    id: string,
    permission: string,
    type?: string,
    scopes?: readonly string[],
  ): ClientRule | undefined {
    const c = this.#clients.get(id);
    if (!c || !this.#known(permission, type)) return;
    const rule = c.rules.get(key(permission, type));
    if (rule?.requiredScope && !scopes?.includes(rule.requiredScope)) return;
    return (
      rule ??
      (c.all ? Object.freeze({ permission, ...(type ? { resourceType: type } : {}) }) : undefined)
    );
  }
}
