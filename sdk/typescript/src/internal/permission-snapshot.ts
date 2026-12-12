import { randomUUID } from "node:crypto";
import { snapshotAuditLimit } from "./audit-batch.js";
import {
  bounded,
  commitAuditBatch,
  commitAuditEvent,
  known,
  type AuditAppendBatch,
} from "./audited-decision.js";
import { validateAuditShape } from "./audit-shape.js";
import { checkCancellation, HeimdallError } from "./errors.js";
import { sdkVersion } from "./version.js";

export type PermissionDecision = Readonly<{ permission: string; allowed: boolean }>;
type State = Readonly<{ active: boolean; revision?: string }>;
export type SnapshotSource = Readonly<{
  modelId: string;
  manifestVersion: number;
  batchSize: number;
  permissions: Readonly<Record<string, string>>;
  state(signal: AbortSignal): Promise<State>;
  batch(user: string, actions: readonly string[], signal: AbortSignal): Promise<boolean[]>;
}>;
type Call = {
  source: SnapshotSource;
  actions: readonly string[];
  parent: string;
  productId: string;
  environment: string;
  policyVersion: string;
  workspaceId: string;
  actor: object;
  user: string;
  allowedByClient: (action: string) => boolean;
  task?: (action: string, signal: AbortSignal) => Promise<boolean>;
  append: Parameters<typeof commitAuditEvent>[1];
  appendBatch?: AuditAppendBatch;
  now: () => number;
};

export function snapshotActions(source: SnapshotSource, requested: readonly string[] | undefined) {
  if (requested === undefined) return Object.keys(source.permissions).sort();
  if (!Array.isArray(requested) || requested.length > snapshotAuditLimit)
    throw new HeimdallError("invalid_argument");
  const actions = Array.from(requested as readonly string[]);
  if (
    new Set(actions).size !== actions.length ||
    actions.some((p) => typeof p !== "string" || !Object.hasOwn(source.permissions, p))
  )
    throw new HeimdallError("invalid_argument");
  return actions;
}

function requested(call: Call, permission: string, requestId: string, revision?: string) {
  const at = call.now();
  return {
    schemaVersion: 1,
    eventId: randomUUID(),
    eventType: "heimdall.authorization.requested",
    eventVersion: 1,
    occurredAt: at,
    recordedAt: at,
    productId: call.productId,
    environment: call.environment,
    tenantId: call.workspaceId,
    actor: call.actor,
    target: { type: "workspace", id: call.workspaceId },
    action: permission,
    permission,
    outcome: "requested",
    requestId,
    source: "sdk",
    sdkVersion,
    attributes: revision === undefined ? {} : { workspaceRevision: revision },
    decisionId: randomUUID(),
    parentDecisionId: call.parent,
    modelId: call.source.modelId,
    manifestVersion: call.source.manifestVersion,
    policyVersion: call.policyVersion,
  };
}

async function resolve(
  call: Call,
  answers: Map<string, boolean>,
  signal: AbortSignal,
  before: State,
) {
  const { source, user, actions, task } = call;
  const eligible: string[] = [];
  for (const action of actions) {
    if (before.active && call.allowedByClient(action)) eligible.push(action);
    else answers.set(action, false);
  }
  // A restricted task is authorized through its live grant chain. The
  // principal's independent workspace rights cannot stand in for that chain.
  if (task) {
    for (const action of eligible)
      answers.set(action, await bounded((s) => task(action, s), signal));
  } else {
    for (let offset = 0; offset < eligible.length; offset += source.batchSize) {
      const chunk = eligible.slice(offset, offset + source.batchSize);
      const results = await bounded((s) => source.batch(user, chunk, s), signal);
      if (
        !Array.isArray(results) ||
        results.length !== chunk.length ||
        chunk.some((_, i) => typeof results[i] !== "boolean")
      )
        throw new HeimdallError("unavailable");
      chunk.forEach((action, i) => answers.set(action, results[i]!));
    }
  }
  const after = await bounded(source.state, signal);
  if (after.active !== before.active || after.revision !== before.revision)
    throw new HeimdallError("unavailable");
  checkCancellation(signal);
}

// Issue receipts before dispatch. A later chunk may fail. Keep the completed
// item outcomes, mark unfinished work and withhold the entire snapshot.
export async function auditedSnapshot(
  call: Call,
  signal: AbortSignal,
): Promise<PermissionDecision[]> {
  const requestId = randomUUID();
  const commit = (event: Parameters<typeof commitAuditEvent>[0]) =>
    commitAuditEvent(event, call.append, validateAuditShape);
  const requests: ReturnType<typeof requested>[] = [];
  const answers = new Map<string, boolean>();
  let failure: HeimdallError | undefined;
  try {
    const before = await bounded(call.source.state, signal);
    if (call.appendBatch && call.actions.length > 0) {
      const batch = call.actions.map((action) =>
        requested(call, action, requestId, before.revision),
      );
      await commitAuditBatch(batch, call.appendBatch, validateAuditShape, signal);
      requests.push(...batch);
    } else {
      for (const action of call.actions) {
        checkCancellation(signal);
        const event = requested(call, action, requestId, before.revision);
        await commit(event);
        requests.push(event);
      }
    }
    await resolve(call, answers, signal, before);
  } catch (error) {
    failure = known(error);
  }
  const results: PermissionDecision[] = [];
  // One finalization budget for the whole batch, including receipts after cancellation.
  const finalize = AbortSignal.timeout(5000);
  let receiptFailure = false;
  const complete = (event: (typeof requests)[number]) => {
    const allowed = answers.get(event.permission);
    const at = Math.max(call.now(), event.recordedAt);
    const incomplete = allowed === undefined;
    const code = failure?.code ?? "unavailable";
    const outcome = incomplete
      ? code === "cancelled"
        ? "cancelled"
        : code === "unauthenticated" || code === "forbidden"
          ? "deny"
          : "unavailable"
      : allowed
        ? "allow"
        : "deny";
    if (!incomplete) results.push(Object.freeze({ permission: event.permission, allowed }));
    return {
      ...event,
      eventId: randomUUID(),
      occurredAt: at,
      recordedAt: at,
      eventType: "heimdall.authorization.completed",
      outcome,
      ...(incomplete ? { reasonCode: code } : {}),
    };
  };
  if (call.appendBatch && requests.length > 0) {
    await commitAuditBatch(requests.map(complete), call.appendBatch, validateAuditShape, finalize);
  } else {
    for (const event of requests) {
      if (finalize.aborted) {
        receiptFailure = true;
        break;
      }
      try {
        await commit(complete(event));
      } catch {
        receiptFailure = true;
      }
    }
  }
  if (receiptFailure) throw new HeimdallError("audit_unavailable");
  if (failure) throw failure;
  checkCancellation(signal);
  if (results.length !== call.actions.length) throw new HeimdallError("unavailable");
  return results;
}
