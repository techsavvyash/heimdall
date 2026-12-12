import { createHash } from "node:crypto";
import { HeimdallError } from "../errors.js";
import { decodeIdentity } from "../identity-encoding.js";
import type { Binding, Scope, Tuple } from "./types.js";

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const token = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  !/[^A-Za-z0-9_-]/.test(value);
export const hexDigest = (value: unknown): value is string =>
  typeof value === "string" && value.length === 64 && !/[^a-f0-9]/.test(value);
export const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
export const validScope = (scope: Scope) =>
  scope &&
  token(scope.productId, 64) &&
  token(scope.environment, 64) &&
  token(scope.workspaceId, 128);
export const validBinding = (binding: Binding) =>
  binding &&
  token(binding.storeId, 128) &&
  token(binding.modelId, 128) &&
  hexDigest(binding.modelHash) &&
  positive(binding.manifestVersion) &&
  binding.manifestVersion <= 2147483647;
export const sameBinding = (left: Binding | null, right: Binding) =>
  left?.storeId === right.storeId &&
  left.modelId === right.modelId &&
  left.modelHash === right.modelHash &&
  left.manifestVersion === right.manifestVersion;
export const scopeKey = (scope: Scope) =>
  `${scope.productId}|${scope.environment}|${scope.workspaceId}`;
export const workspace = (scope: Scope) => "workspace:" + scope.workspaceId;
const prefix = (scope: Scope) => digest("heimdall.role.scope.v1|" + scopeKey(scope));
export const customRole = (scope: Scope, roleId: string) =>
  `workspace_role:v1.${prefix(scope)}.${roleId}`;
const membership = (scope: Scope, identityHash: string, generation: number) =>
  "role_membership:v1." +
  digest(`heimdall.role.membership.v1|${scopeKey(scope)}|${identityHash}|${generation}`);
export function membershipTuple(scope: Scope, user: string, generation: number): Tuple {
  if (!validScope(scope) || !positive(generation)) throw new HeimdallError("invalid_argument");
  decodeIdentity(user);
  return { user, relation: "identity", object: membership(scope, digest(user), generation) };
}
export const assignmentTuple = (
  scope: Scope,
  roleId: string,
  identityHash: string,
  generation: number,
): Tuple => ({
  user: membership(scope, identityHash, generation) + "#identity",
  relation: "member",
  object: customRole(scope, roleId),
});
