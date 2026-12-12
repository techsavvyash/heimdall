import type { Pool } from "pg";
import { HeimdallError } from "../errors.js";
import { query } from "./query.js";

export const v06FoundationChecksum =
  "ef6d6f07c2541055a12cfe9231133a4d549035a776ef06dc5802878e17c55904";

// Phase 1 stages the schema with this gate closed. Feature-specific readiness
// and cutover proofs are required before a runtime can admit protected work.
export async function checkV06Readiness(pool: Pool, signal?: AbortSignal): Promise<void> {
  const rows = await query<{ ready: boolean }>(
    pool,
    "SELECT heimdall_v06.ready($1, 6, 6) AS ready",
    [v06FoundationChecksum],
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}
