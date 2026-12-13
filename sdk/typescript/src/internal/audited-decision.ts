import { randomUUID } from "node:crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { validateSnapshotAuditBatch } from "./audit-batch.js";
import { auditDigest, validateAuditReceipt } from "./audit-receipts.js";
import { validateAuditEvent } from "./audit.js";
import { bounded } from "./cancellation.js";
import { domainPromise, domainSync, failureForAudit, providerPromise } from "./effect-runtime.js";
import { HeimdallError, checkCancellation } from "./errors.js";

export { bounded };

type Event = Record<string, unknown>;
type Receipt = Parameters<typeof validateAuditReceipt>[2];
export type AuditAppendBatch = (
  events: readonly Event[],
  signal: AbortSignal,
) => Promise<Receipt[]>;
type Requested = Event & {
  productId: string;
  environment: string;
  eventId: string;
  recordedAt: number;
};

export function known(error: unknown): HeimdallError {
  return error instanceof HeimdallError
    ? new HeimdallError(error.code)
    : new HeimdallError("unavailable");
}
// Internal only: the caller must authenticate the actor and construct trusted request metadata.
export class AuditedDecision {
  constructor(
    private readonly productId: string,
    private readonly environment: string,
    private readonly append: (event: Event, signal: AbortSignal) => Promise<Receipt>,
    private readonly validate: (event: Event) => void,
    private readonly now: () => number = Date.now,
  ) {
    if (
      ![productId, environment].every(
        (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v),
      ) ||
      typeof append !== "function" ||
      typeof validate !== "function" ||
      typeof now !== "function"
    )
      throw new HeimdallError("invalid_argument");
  }
  private commit(event: Requested) {
    return commitAuditEvent(event, this.append, this.validate);
  }
  run(
    input: Requested,
    evaluate: (signal: AbortSignal, decisionId: string) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (typeof evaluate !== "function")
      return Promise.reject(new HeimdallError("invalid_argument"));
    return Effect.runPromise(
      this.runEffect(
        input,
        (operation, id) =>
          providerPromise(() => bounded((s) => evaluate(s, id), operation), operation),
        signal,
      ),
    );
  }
  runEffect(
    input: Requested,
    evaluate: (signal: AbortSignal, decisionId: string) => Effect.Effect<boolean, HeimdallError>,
    signal?: AbortSignal,
  ): Effect.Effect<boolean, HeimdallError> {
    return Effect.gen({ self: this }, function* () {
      const operation = AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
      let request: Requested;
      try {
        request = structuredClone(input);
        this.validate(request);
        validateAuditEvent(
          request as unknown as Parameters<typeof validateAuditEvent>[0],
          "sdk",
          () => false,
        );
        auditDigest(request);
        if (
          request.productId !== this.productId ||
          request.environment !== this.environment ||
          request.eventType !== "heimdall.authorization.requested" ||
          request.outcome !== "requested" ||
          typeof evaluate !== "function"
        )
          throw new Error();
      } catch {
        return yield* Effect.fail(new HeimdallError("invalid_argument"));
      }
      request.eventId = randomUUID();
      const decisionId = randomUUID();
      request.decisionId = decisionId;
      yield* domainPromise(() => this.commit(request));
      const evaluated = yield* Effect.exit(
        Effect.gen(function* () {
          yield* domainSync(() => checkCancellation(operation));
          const result = yield* evaluate(operation, decisionId);
          if (typeof result !== "boolean")
            return yield* Effect.fail(new HeimdallError("unavailable"));
          return yield* domainSync(() => {
            checkCancellation(operation);
            return result;
          });
        }),
      );
      const failure = Exit.isFailure(evaluated) ? failureForAudit(evaluated.cause) : undefined;
      const outcome = failure
        ? failure.code === "cancelled"
          ? "cancelled"
          : failure.code === "invalid_argument"
            ? "invalid"
            : ["unauthenticated", "forbidden"].includes(failure.code)
              ? "deny"
              : "unavailable"
        : Exit.isSuccess(evaluated) && evaluated.value
          ? "allow"
          : "deny";
      const recordedAt = Math.max(request.recordedAt, this.now());
      const completed: Requested = {
        ...request,
        eventId: randomUUID(),
        eventType: "heimdall.authorization.completed",
        outcome,
        occurredAt: recordedAt,
        recordedAt,
        ...(failure ? { reasonCode: failure.code } : {}),
      };
      // Never copy an arbitrary error message, evaluation return value, or stack into audit.
      const committed = yield* Effect.exit(domainPromise(() => this.commit(completed)));
      if (Exit.isFailure(committed) && Exit.isFailure(evaluated) && Cause.hasDies(evaluated.cause))
        return yield* Effect.failCause(Cause.combine(evaluated.cause, committed.cause));
      yield* committed;
      const result = yield* evaluated;
      return yield* domainSync(() => {
        checkCancellation(operation);
        return result;
      });
    });
  }
}

export async function commitAuditEvent(
  event: Requested,
  append: (event: Event, signal: AbortSignal) => Promise<Receipt>,
  validate: (event: Event) => void,
) {
  try {
    validate(event);
    validateAuditEvent(
      event as unknown as Parameters<typeof validateAuditEvent>[0],
      "sdk",
      () => false,
    );
    const digest = auditDigest(event);
    // A separate bounded finalization budget permits durable cancellation outcomes.
    const receipt = await bounded(
      (signal) => append(structuredClone(event), signal),
      AbortSignal.timeout(5000),
    );
    validateAuditReceipt(event, digest, receipt);
  } catch {
    throw new HeimdallError("audit_unavailable");
  }
}

export async function commitAuditBatch(
  events: readonly Requested[],
  append: AuditAppendBatch,
  validate: (event: Event) => void,
  signal: AbortSignal,
) {
  try {
    validateSnapshotAuditBatch(events);
    const digests = events.map((event) => {
      validate(event);
      validateAuditEvent(
        event as unknown as Parameters<typeof validateAuditEvent>[0],
        "sdk",
        () => false,
      );
      return auditDigest(event);
    });
    const receipts = await bounded(
      (operation) => append(structuredClone(events), operation),
      signal,
    );
    if (!Array.isArray(receipts) || receipts.length !== events.length) throw new Error();
    events.forEach((event, index) =>
      validateAuditReceipt(event, digests[index]!, receipts[index]!),
    );
  } catch {
    throw new HeimdallError("audit_unavailable");
  }
}
