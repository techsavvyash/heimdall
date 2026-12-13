import { HeimdallError } from "./errors.js";

export const snapshotAuditLimit = 256;

// Each durable transaction belongs to one authorization snapshot and phase.
export function validateSnapshotAuditBatch(events: readonly Record<string, unknown>[]) {
  if (!Array.isArray(events) || events.length === 0 || events.length > snapshotAuditLimit)
    throw new HeimdallError("invalid_argument");
  const first = events[0]!;
  if (
    !first ||
    (first.eventType !== "heimdall.authorization.requested" &&
      first.eventType !== "heimdall.authorization.completed") ||
    typeof first.parentDecisionId !== "string" ||
    typeof first.requestId !== "string" ||
    typeof first.tenantId !== "string"
  )
    throw new HeimdallError("invalid_argument");

  const eventIds = new Set<string>();
  const decisionIds = new Set<string>();
  for (const event of events) {
    if (
      !event ||
      event.source !== "sdk" ||
      event.eventType !== first.eventType ||
      event.productId !== first.productId ||
      event.environment !== first.environment ||
      event.tenantId !== first.tenantId ||
      event.parentDecisionId !== first.parentDecisionId ||
      event.requestId !== first.requestId ||
      event.outcome === "outcome_unknown" ||
      typeof event.eventId !== "string" ||
      typeof event.decisionId !== "string" ||
      eventIds.has(event.eventId) ||
      decisionIds.has(event.decisionId)
    )
      throw new HeimdallError("invalid_argument");
    eventIds.add(event.eventId);
    decisionIds.add(event.decisionId);
  }
}
