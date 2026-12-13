import type { ExecutionContext } from "../delegation/types.js";
import { forbidden, sameActor } from "../delegation/validation.js";
import { checkCancellation } from "../errors.js";

export function checkTaskContext(
  audited: ExecutionContext,
  current: ExecutionContext,
  signal: AbortSignal,
): void {
  checkCancellation(signal);
  const initiator = audited.initiator;
  const currentInitiator = current.initiator;
  const sameInitiator =
    initiator === undefined
      ? currentInitiator === undefined
      : currentInitiator !== undefined && sameActor(initiator, currentInitiator);
  if (
    audited.executionId !== current.executionId ||
    audited.mode !== current.mode ||
    !sameActor(audited.actor, current.actor) ||
    !sameActor(audited.authority, current.authority) ||
    !sameInitiator ||
    audited.instructionId !== current.instructionId ||
    audited.clientId !== current.clientId ||
    audited.audience !== current.audience ||
    audited.expiresAt !== current.expiresAt ||
    audited.grantLineage.length !== current.grantLineage.length ||
    audited.grantLineage.some(({ id, revision }, index) => {
      const entry = current.grantLineage[index];
      return entry?.id !== id || entry.revision !== revision;
    })
  )
    forbidden();
}
