import type {
  ActorRef,
  ExecutionEvidence,
  Participant,
  RecordReference,
  StateRecord,
  Target,
} from "./types.js";
import {
  actorRef,
  executionEvidence,
  identifier,
  positive,
  sameActor,
  targetRef,
  targetRefs,
  unavailable,
  validClient,
} from "./validation.js";

const header = ["formatVersion", "kind", "id", "revision", "issuedAt", "expiresAt"];

function exact(value: unknown, required: string[], optional: string[] = []): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    required.every((field) => Object.hasOwn(value, field)) &&
    Object.keys(value).every((field) => required.includes(field) || optional.includes(field))
  );
}

function validActor(actor: ActorRef): boolean {
  return exact(actor, ["kind", "issuer", "subject"]) && actorRef(actor) !== undefined;
}

function validParticipant(participant: Participant): boolean {
  return (
    exact(participant, ["actor", "generation"]) &&
    positive(participant.generation) &&
    validActor(participant.actor)
  );
}

function validReference(reference: RecordReference): boolean {
  return (
    exact(reference, ["id", "revision"]) && identifier(reference.id) && positive(reference.revision)
  );
}

function validTarget(target: Target): boolean {
  return (
    exact(target, ["permission"], ["resourceType", "resourceId"]) && targetRef(target) !== undefined
  );
}

function validTargets(targets: readonly Target[]): boolean {
  return targetRefs(targets).length === targets.length && targets.every(validTarget);
}

function validEvidence(evidence: ExecutionEvidence): boolean {
  return (
    exact(
      evidence,
      ["clientId", "audience", "executionId", "mode", "proofDigest", "executor"],
      ["authorityId"],
    ) &&
    validActor(evidence.executor) &&
    executionEvidence(evidence) !== undefined
  );
}

export function decodeState(body: unknown, kind: StateRecord["kind"], id: string): StateRecord {
  if (typeof body !== "object" || body === null || Array.isArray(body)) unavailable();
  const record = body as StateRecord;
  try {
    if (
      record.kind !== kind ||
      record.id !== id ||
      record.formatVersion !== 1 ||
      !positive(record.revision) ||
      !positive(record.issuedAt) ||
      !positive(record.expiresAt) ||
      record.expiresAt <= record.issuedAt
    )
      unavailable();
    if (record.kind === "grant") {
      if (
        !exact(
          record,
          [
            ...header,
            "revoked",
            "allowRedelegation",
            "clientId",
            "audience",
            "grantor",
            "recipient",
            "targets",
          ],
          ["parent", "issuerExecution"],
        ) ||
        typeof record.revoked !== "boolean" ||
        typeof record.allowRedelegation !== "boolean" ||
        !validClient(record.clientId, record.audience) ||
        !validParticipant(record.grantor) ||
        !validParticipant(record.recipient) ||
        !validTargets(record.targets) ||
        (record.parent !== undefined && !validReference(record.parent)) ||
        (record.issuerExecution !== undefined && !validReference(record.issuerExecution))
      )
        unavailable();
      return record;
    }
    if (record.revision !== 1) unavailable();
    if (record.kind === "instruction") {
      if (
        !exact(
          record,
          [...header, "clientId", "audience", "initiator", "executor", "target"],
          ["issuerExecution"],
        ) ||
        !validClient(record.clientId, record.audience) ||
        !validParticipant(record.initiator) ||
        !validParticipant(record.executor) ||
        record.initiator.actor.subject === record.executor.actor.subject ||
        !validTarget(record.target) ||
        (record.issuerExecution !== undefined && !validReference(record.issuerExecution))
      )
        unavailable();
      return record;
    }
    if (
      !exact(
        record,
        [...header, "evidence", "executor", "authority", "targets"],
        ["initiator", "reference"],
      ) ||
      !validEvidence(record.evidence) ||
      record.evidence.executionId !== id ||
      !validParticipant(record.executor) ||
      !sameActor(record.evidence.executor, record.executor.actor) ||
      !validActor(record.authority) ||
      !validTargets(record.targets) ||
      (record.initiator !== undefined && !validActor(record.initiator)) ||
      (record.reference !== undefined && !validReference(record.reference))
    )
      unavailable();
    if (
      record.evidence.mode === "instructed" &&
      (record.initiator === undefined ||
        record.initiator.subject === record.executor.actor.subject ||
        !sameActor(record.authority, record.executor.actor) ||
        record.reference?.id !== record.evidence.authorityId ||
        record.targets.length !== 1)
    )
      unavailable();
    return record;
  } catch {
    return unavailable();
  }
}
