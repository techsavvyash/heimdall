import { randomUUID } from "node:crypto";
import { bounded } from "./cancellation.js";
import { checkCancellation, HeimdallError, redactError } from "./errors.js";

export async function browserRead<A>(
  read: (signal: AbortSignal) => Promise<A>,
  caller: AbortSignal,
): Promise<A> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(5000)]);
  try {
    const value = await bounded(read, signal);
    checkCancellation(signal);
    return value;
  } catch (error) {
    checkCancellation(signal);
    throw error instanceof HeimdallError ? redactError(error) : new HeimdallError("unavailable");
  }
}

export async function browserWrite<A>(
  write: (signal: AbortSignal) => Promise<A>,
  caller: AbortSignal,
  operationId: string = randomUUID(),
  timeoutMs = 5000,
): Promise<A> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]);
  let dispatched = false;
  try {
    const value = await bounded((operation) => {
      dispatched = true;
      return write(operation);
    }, signal);
    checkCancellation(signal);
    return value;
  } catch (error) {
    if (error instanceof HeimdallError && error.code === "outcome_unknown")
      throw new HeimdallError("outcome_unknown", redactError(error).operationId ?? operationId);
    if (dispatched && signal.aborted) throw new HeimdallError("outcome_unknown", operationId);
    checkCancellation(signal);
    throw error instanceof HeimdallError ? redactError(error) : new HeimdallError("unavailable");
  }
}
