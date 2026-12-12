import type { Pool } from "pg";
import { RecordCipher } from "../envelopes.js";
import { HeimdallError } from "../errors.js";
import { query } from "./query.js";
import { boundRetentionSQL, retentionArgs } from "./readiness.js";

export type BoundSessionKeys = {
  activeKeyId: string;
  keys: Readonly<Record<string, Uint8Array>>;
};

// Select exactly one protocol. A staged migration never enables login.
export class BoundSessionStore {
  readonly cipher: RecordCipher;
  constructor(
    readonly pool: Pool,
    keys: BoundSessionKeys,
  ) {
    if (typeof pool?.connect !== "function" || !keys?.keys)
      throw new HeimdallError("invalid_argument");
    this.cipher = new RecordCipher(keys.activeKeyId, keys.keys);
    Object.freeze(this);
  }

  async ready(signal: AbortSignal) {
    const rows = await query<{ ready: boolean }>(
      this.pool,
      `SELECT storage.ready
 AND has_function_privilege('heimdall_bindings.apply(jsonb)','EXECUTE')
 AND has_function_privilege('heimdall_bindings.apply_session(jsonb)','EXECUTE')
 AND has_function_privilege('heimdall_sign_in.apply(jsonb)','EXECUTE') AS ready
 FROM (${boundRetentionSQL}) storage`,
      retentionArgs,
      false,
      signal,
    );
    if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
  }
}
