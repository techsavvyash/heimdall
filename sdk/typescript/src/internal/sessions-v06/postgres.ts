import type { Pool, PoolClient } from "pg";
import { HeimdallError, checkCancellation } from "../errors.js";
import { readSnapshot, transaction } from "../postgres/query.js";
import { identifier, unavailable } from "./policy.js";
import { ReauthenticationRequired } from "./types.js";

type Fields = Record<string, unknown>;

export async function applySession(
  pool: Pool,
  binding: Fields,
  fields: Fields,
  signal: AbortSignal,
): Promise<Fields> {
  const execute = async (client: PoolClient) => {
    await client.query(
      "SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'; SET LOCAL idle_in_transaction_session_timeout='5s'",
    );
    checkCancellation(signal);
    const result = await client.query<{ result: unknown }>(
      "SELECT heimdall_bindings.apply_session($1::jsonb) AS result",
      [JSON.stringify({ ...fields, version: 1, binding })],
    );
    const row = result.rows[0]?.result;
    if (result.rows.length !== 1 || typeof row !== "object" || row === null || Array.isArray(row))
      throw unavailable();
    return row as Fields;
  };
  try {
    const row =
      fields.op === "owns"
        ? await readSnapshot(pool, execute, signal, "read committed")
        : await transaction(pool, execute, signal);
    // Binding calls may consume a failed one-time flow. Inspect the
    // application outcome only after the database transaction commits.
    switch (row.code) {
      case undefined:
        return row;
      case "reauth_required":
        throw new ReauthenticationRequired();
      case "conflict":
      case "forbidden":
      case "unauthenticated":
      case "audit_unavailable":
      case "unavailable":
      case "invalid_argument":
        throw new HeimdallError(row.code);
      default:
        throw unavailable();
    }
  } catch (error) {
    if (
      error instanceof HeimdallError &&
      error.code === "outcome_unknown" &&
      identifier(fields.operationId)
    )
      throw new HeimdallError(error.code, fields.operationId);
    throw error;
  }
}
