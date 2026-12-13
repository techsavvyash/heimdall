import { setTimeout as delay } from "node:timers/promises";
import { checkCancellation } from "../internal/errors.js";
import { providerRequest } from "./provider-request.js";
export { providerId } from "./provider-request.js";

// A new project or client may not be visible in ZITADEL's read model yet.
// Only a 404 (null) on the exact ID we just created is safe to poll.
export async function readZitadel<T>(
  created: boolean,
  signal: AbortSignal,
  read: () => Promise<T | null>,
) {
  let result = await read();
  if (!created) return result;
  for (const ms of [50, 100, 200, 400, 800]) {
    if (result !== null) break;
    try {
      await delay(ms, undefined, { signal });
    } catch (error) {
      checkCancellation(signal);
      throw error;
    }
    result = await read();
  }
  return result;
}

export function zitadel(
  issuer: string,
  token: string,
  profile: "production" | "loopback",
  signal: AbortSignal,
) {
  return providerRequest(issuer, token, profile, signal, { "connect-protocol-version": "1" });
}
