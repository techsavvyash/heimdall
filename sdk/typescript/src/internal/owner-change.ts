import { decodeIdentity, encodeIdentity } from "./identity-encoding.js";
import { HeimdallError } from "./errors.js";
import type { PinnedModel } from "./model-binding.js";
import { ownerChangeKinds, type Intent } from "./operations.js";

export async function planOwnerChange(
  model: PinnedModel,
  ownerRole: string,
  intent: Intent,
  signal: AbortSignal,
  recovering = false,
) {
  const { kind, workspaceId, actor, target } = intent;
  if (!ownerChangeKinds.some((choice) => choice === kind))
    throw new HeimdallError("invalid_argument");
  const verified = await model.verify(signal);
  const owner = verified.roles[ownerRole]!.assignment;
  if (
    !recovering &&
    kind !== "import_owner" &&
    !(await model.checkRole(
      encodeIdentity(actor.issuer, actor.subject),
      workspaceId,
      ownerRole,
      signal,
    ))
  )
    throw new HeimdallError("forbidden");

  const user = encodeIdentity(target.issuer, target.subject);
  const current = await model.directMembership(user, workspaceId, signal);
  const next = new Set(current);
  if (kind === "grant_owner" || kind === "import_owner") {
    if (kind === "grant_owner" && !current.has("member")) throw new HeimdallError("not_found");
    next.add("member");
    next.add(owner);
  } else {
    if (!recovering && (!current.has("member") || !current.has(owner)))
      throw new HeimdallError("conflict");
    if (current.has(owner)) {
      const cursors = new Set<string>();
      let cursor: string | null = null;
      let otherOwner = false;
      do {
        const page = await model.readDirectPrincipals(workspaceId, owner, cursor, signal);
        for (const other of page.users) {
          if (other === user || decodeIdentity(other).issuer !== target.issuer) continue;
          const roles = await model.directMembership(other, workspaceId, signal);
          if (roles.has("member") && roles.has(owner)) {
            otherOwner = true;
            break;
          }
        }
        cursor = page.next;
        if (cursor && cursors.has(cursor)) throw new HeimdallError("unavailable");
        if (cursor) cursors.add(cursor);
      } while (!otherOwner && cursor);
      if (!otherOwner) throw new HeimdallError("conflict");
    }
    if (kind === "remove_owner") next.clear();
    else next.delete(owner);
  }
  const writes = [...next].filter((relation) => !current.has(relation));
  const deletes = [...current].filter((relation) => !next.has(relation) && relation !== owner);
  if (current.has(owner) && !next.has(owner)) deletes.push(owner);
  return async (operationId: string, operation: AbortSignal) => {
    try {
      for (let i = 0; i + 100 < deletes.length; i += 100)
        await model.writeDirectMembership(
          user,
          workspaceId,
          [],
          deletes.slice(i, i + 100),
          operation,
        );
      const lastBatch = deletes.slice(Math.max(0, Math.ceil(deletes.length / 100) - 1) * 100);
      await model.writeDirectMembership(user, workspaceId, writes, lastBatch, operation);
      const observed = await model.directMembership(user, workspaceId, operation);
      if (observed.size !== next.size || [...next].some((relation) => !observed.has(relation)))
        throw new HeimdallError("unavailable");
    } catch {
      throw new HeimdallError("outcome_unknown", operationId);
    }
  };
}
