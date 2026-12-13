import { checkCancellation } from "./errors.js";

export async function bounded<T>(
  action: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  checkCancellation(signal);
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        checkCancellation(signal);
        return action(signal);
      }),
      new Promise<never>((_resolve, reject) => {
        abort = () => {
          try {
            checkCancellation(signal);
          } catch (e) {
            reject(e);
          }
        };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}
export function boundedResponse(
  request: (signal: AbortSignal) => Promise<Response>,
  signal: AbortSignal,
): Promise<Response> {
  return bounded(async (operation) => {
    const response = await request(operation);
    if (operation.aborted) await response.body?.cancel();
    checkCancellation(operation);
    return response;
  }, signal);
}
