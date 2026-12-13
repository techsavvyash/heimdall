import type { Pool } from "pg";
import { checkCancellation, HeimdallError } from "../errors.js";
import { transaction } from "../postgres/query.js";
import { digest, timestamp } from "./enrollment.js";
import { ascii, invalid, unavailable } from "./transport.js";
import type { FlowKey, FlowStore, Step, StoredStep } from "./types.js";

export class PostgresSignInStore implements FlowStore {
  constructor(private readonly pool: Pool) {
    if (!pool || typeof pool.connect !== "function") throw invalid();
  }

  async #apply(key: FlowKey, request: object, signal: AbortSignal) {
    const { productId, environment, issuer, clientId, audience } = key.scope;
    const payload = JSON.stringify({
      version: 1,
      scope: digest(JSON.stringify([productId, environment, issuer, clientId, audience])),
      reference: key.refDigest,
      browser: key.browserDigest,
      ...request,
    });
    const result = await transaction(
      this.pool,
      async (client) => {
        await client.query(
          "SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'; SET LOCAL idle_in_transaction_session_timeout='5s'",
        );
        checkCancellation(signal);
        const rows = (
          await client.query<{ result: Record<string, unknown> }>(
            "SELECT heimdall_sign_in.apply($1::jsonb) AS result",
            [payload],
          )
        ).rows;
        if (rows.length !== 1 || !rows[0]?.result || typeof rows[0].result !== "object")
          throw unavailable();
        return rows[0].result;
      },
      signal,
    );
    switch (result.code) {
      case undefined:
        return result;
      case "unauthenticated":
      case "invalid_argument":
      case "conflict":
        throw new HeimdallError(result.code);
      default:
        throw unavailable();
    }
  }

  async start(key: FlowKey, step: StoredStep, signal: AbortSignal) {
    await this.#apply(key, { op: "start", ...step }, signal);
  }

  async claim(key: FlowKey, step: Step, signal: AbortSignal): Promise<StoredStep> {
    const result = await this.#apply(key, { op: "claim", step }, signal);
    if (result.step !== step || !timestamp(result.expiresAt) || !ascii(result.sealed, 32768))
      throw unavailable();
    return { step, expiresAt: result.expiresAt, sealed: result.sealed };
  }

  async settle(
    key: FlowKey,
    next: { key: FlowKey; step: StoredStep } | undefined,
    signal: AbortSignal,
  ) {
    await this.#apply(
      key,
      {
        op: "settle",
        ...(next === undefined ? {} : { nextReference: next.key.refDigest, ...next.step }),
      },
      signal,
    );
  }

  async cancel(key: FlowKey, signal: AbortSignal) {
    await this.#apply(key, { op: "cancel" }, signal);
  }
}
