import type { RolePolicyMapping } from "./compile.js";

export type Scope = { productId: string; environment: string; workspaceId: string };
export type Binding = {
  storeId: string;
  modelId: string;
  modelHash: string;
  manifestVersion: number;
};
export type Tuple = { user: string; relation: string; object: string };
export type Change = { tuple: Tuple; present: boolean; before: boolean };
export type Request = { expectedRevision: number; idempotencyKey: string };
export type Adjustment = Request & { role: string; permission: string; enabled: boolean };
export type CustomRole = Request & { name: string; permissions: string[] };
export type RoleUpdate = Request & { roleId: string; name?: string; permissions?: string[] };
export type Retirement = Request & { roleId: string };
export type Assignment = Retirement & { target: string };
export type Initialization = { idempotencyKey: string };
export type Migration = Request & { proof: string };
type Role = { id: string; name: string; permissions: string[] };
export type State = {
  revision: number;
  switches: Record<string, Record<string, boolean>>;
  defaults: Record<string, Record<string, boolean>>;
  mapping: RolePolicyMapping;
  roles: (Role & { assignments: Record<string, number> })[];
};
export type Snapshot = {
  workspaceRevision: string;
  blocked: boolean;
  binding: Binding | null;
  state: State | null;
};
export type Receipt = {
  operationId: string;
  status: "confirmed" | "failed";
  revision: number;
  roleId?: string;
};
export type Operation = {
  id: string;
  digest: string;
  binding: Binding;
  action: Action;
  previousBinding?: Binding;
  actorHash: string;
  baseRevision: number;
  next: State;
  changes: Change[];
  roleId?: string;
};
export type JournalEntry = { operation: Operation; receipt: Receipt | null };
type Action =
  | "read"
  | "initialize"
  | "set"
  | "create"
  | "update"
  | "retire"
  | "assign"
  | "unassign"
  | "recover"
  | "preview"
  | "migrate";
export type Authorization = {
  action: Action;
  actor: string;
  role?: string;
  target?: string;
  permissions?: readonly string[];
};
export type Audit = Authorization & {
  phase: "allowed" | "denied" | "confirmed" | "failed";
  operationId?: string;
  recovery?: boolean;
};
export type Store = {
  load(scope: Scope, signal?: AbortSignal): Promise<Snapshot>;
  loadMaintenance(scope: Scope, signal?: AbortSignal): Promise<Snapshot>;
  ready(scope: Scope, binding: Binding, signal?: AbortSignal): Promise<void>;
  find(scope: Scope, id: string, signal?: AbortSignal): Promise<JournalEntry | null>;
  begin(
    scope: Scope,
    workspaceRevision: string,
    operation: Operation,
    signal?: AbortSignal,
  ): Promise<void>;
  finish(
    scope: Scope,
    operation: Operation,
    status: Receipt["status"],
    signal?: AbortSignal,
  ): Promise<Receipt>;
};
export type Ports = {
  store: Store;
  authorize(scope: Scope, request: Authorization, signal: AbortSignal): Promise<boolean>;
  generation(scope: Scope, user: string, signal: AbortSignal): Promise<number>;
  hasRole(scope: Scope, user: string, role: string, signal: AbortSignal): Promise<boolean>;
  canGrant(scope: Scope, user: string, permission: string, signal: AbortSignal): Promise<boolean>;
  apply(
    scope: Scope,
    binding: Binding,
    changes: readonly Change[],
    signal: AbortSignal,
  ): Promise<void>;
  matches(
    scope: Scope,
    binding: Binding,
    changes: readonly Change[],
    signal: AbortSignal,
  ): Promise<boolean>;
  audit(scope: Scope, request: Audit, signal: AbortSignal): Promise<void>;
  verifyQuiescence(
    scope: Scope,
    binding: Binding,
    operationId: string,
    proof: string,
    signal: AbortSignal,
  ): Promise<boolean>;
};
export type ReadResult = {
  revision: number;
  switches: Record<
    string,
    Record<string, { default: boolean; enabled: boolean; overridden: boolean }>
  >;
  roles: Role[];
  allowedCustomPermissions: string[];
  customAssignmentRoles: string[];
};
export type MigrationPreview = {
  previous: Binding;
  candidate: Binding;
  revision: number;
  affectedRoles: { roleId: string; assignments: number; removedPermissions: string[] }[];
  removedAdjustments: { role: string; permission: string }[];
  changedDefaults: { role: string; permission: string; enabled: boolean }[];
};
export type Definition = { binding: Binding; mapping: RolePolicyMapping };
