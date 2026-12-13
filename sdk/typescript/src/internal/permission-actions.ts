import { snapshotAuditLimit } from "./audit-batch.js";
import { HeimdallError } from "./errors.js";

export function snapshotActions(
  permissions: Readonly<Record<string, unknown>>,
  requested: readonly string[] | undefined,
) {
  if (requested === undefined) return Object.keys(permissions).sort();
  if (!Array.isArray(requested) || requested.length > snapshotAuditLimit)
    throw new HeimdallError("invalid_argument");
  const actions = Array.from(requested as readonly string[]);
  if (
    new Set(actions).size !== actions.length ||
    actions.some((p) => typeof p !== "string" || !Object.hasOwn(permissions, p))
  )
    throw new HeimdallError("invalid_argument");
  return actions;
}
