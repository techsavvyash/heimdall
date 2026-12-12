import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import { checkCancellation, HeimdallError } from "./errors.js";

function failDomainOrDie(error: unknown): Effect.Effect<never, HeimdallError> {
  return error instanceof HeimdallError ? Effect.fail(error) : Effect.die(error);
}

export function domainSync<A>(action: () => A): Effect.Effect<A, HeimdallError> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(action());
    } catch (error) {
      return failDomainOrDie(error);
    }
  });
}

export function domainPromise<A>(action: () => Promise<A>): Effect.Effect<A, HeimdallError> {
  return Effect.tryPromise({ try: action, catch: (error) => error }).pipe(
    Effect.catch(failDomainOrDie),
  );
}

/** Provider failures have a public category and must not expose transport details. */
export function providerPromise<A>(
  action: () => Promise<A>,
  signal: AbortSignal,
): Effect.Effect<A, HeimdallError> {
  return domainPromise(async () => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof HeimdallError && error.code === "outcome_unknown")
        throw new HeimdallError(error.code, error.operationId);
      checkCancellation(signal);
      throw error instanceof HeimdallError
        ? new HeimdallError(error.code, error.operationId)
        : new HeimdallError("unavailable");
    }
  });
}

export function failureForAudit(cause: Cause.Cause<HeimdallError>): HeimdallError {
  if (Cause.hasDies(cause)) return new HeimdallError("unavailable");
  return Option.getOrElse(Cause.findErrorOption(cause), () => new HeimdallError("unavailable"));
}

function preserveFinalizationFailure<A>(
  exit: Exit.Exit<A, HeimdallError>,
): Effect.Effect<void, HeimdallError> {
  if (Exit.isSuccess(exit)) return Effect.void;
  const failures = exit.cause.reasons.filter(
    (reason) =>
      Cause.isDieReason(reason) ||
      (Cause.isFailReason(reason) &&
        (reason.error.code === "outcome_unknown" || reason.error.code === "audit_unavailable")),
  );
  return failures.length ? Effect.failCause(Cause.fromReasons(failures)) : Effect.void;
}

/**
 * A fiber can be interrupted while the audited workflow is dispatched. Signal
 * the cancellable work and join it so its independent audit budget can finish.
 */
export function operation<A>(
  make: (signal: AbortSignal) => Effect.Effect<A, HeimdallError>,
  lifetime: AbortSignal,
  caller?: AbortSignal,
): Effect.Effect<A, HeimdallError> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const controller = new AbortController();
      const signal = AbortSignal.any(
        caller ? [lifetime, controller.signal, caller] : [lifetime, controller.signal],
      );
      yield* domainSync(() => checkCancellation(signal));
      const work = yield* Effect.forkChild(make(signal), { uninterruptible: true });
      return yield* restore(Fiber.join(work)).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => controller.abort()).pipe(
            Effect.andThen(Fiber.await(work)),
            Effect.flatMap(preserveFinalizationFailure),
          ),
        ),
      );
    }),
  );
}

/** Join a fiber in the client scope, including when the invoking fiber is interrupted. */
export function scopedOperation<A>(
  effect: Effect.Effect<A, HeimdallError>,
  scope: Scope.Scope,
  lifetime: AbortSignal,
): Effect.Effect<A, HeimdallError> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      yield* domainSync(() => checkCancellation(lifetime));
      const work = yield* Effect.forkIn(restore(effect), scope);
      return yield* restore(Fiber.join(work)).pipe(
        Effect.onInterrupt(() =>
          Fiber.interrupt(work).pipe(
            Effect.andThen(Fiber.await(work)),
            Effect.flatMap(preserveFinalizationFailure),
          ),
        ),
      );
    }),
  );
}
