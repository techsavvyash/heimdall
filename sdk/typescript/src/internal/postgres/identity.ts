import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { encodeIdentity } from "../identity-encoding.js";
import type { IdentityVerifier } from "../identity-verifier.js";
import { parseIdentityContext } from "../identity-context.js";
import { HeimdallError, checkCancellation } from "../errors.js";
import {
  boundRetentionSQL,
  legacyRetentionSQL,
  retentionArgs,
  lockRetentionAdmission,
} from "./readiness.js";
import { query, transaction } from "./query.js";

export function identityHash(issuer: string, subject: string) {
  return createHash("sha256").update(encodeIdentity(issuer, subject), "ascii").digest();
}

export function identityLock(productId: string, environment: string, identity: Buffer) {
  return createHash("sha256")
    .update(`heimdall.identity.v1|${productId}|${environment}|${identity.toString("hex")}`, "ascii")
    .digest()
    .readBigInt64BE()
    .toString();
}

// Identity denial and exact-session invalidation never decrypt session payloads.
export class IdentityRecords {
  private retainedRuntime = false;
  private bound = false;
  static forRetainedRuntime(pool: Pool, productId: string, environment: string, bound = false) {
    const records = this.retainedRecords(pool, productId, environment);
    records.bound = bound;
    return records.identityGate(productId, environment);
  }

  static retainedRecords(pool: Pool, productId: string, environment: string) {
    const records = new IdentityRecords(pool, productId, environment);
    records.retainedRuntime = true;
    return records;
  }

  constructor(
    private readonly pool: Pool,
    private readonly productId: string,
    private readonly environment: string,
    private readonly now: () => number = Date.now,
  ) {
    for (const value of [productId, environment])
      if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}(?![\s\S])/.test(value))
        throw new HeimdallError("invalid_argument");
    if (!pool || typeof pool.connect !== "function" || typeof now !== "function")
      throw new HeimdallError("invalid_argument");
  }
  // Bind to the verifier's immutable scope before attaching this durable gate.
  identityGate(
    productId: string,
    environment: string,
  ): ConstructorParameters<typeof IdentityVerifier>[2] {
    if (productId !== this.productId || environment !== this.environment)
      throw new HeimdallError("invalid_argument");
    return {
      check: (identity, signal) => this.isIdentityDenied(identity.issuer, identity.subject, signal),
      invalidate: async (negative, signal) => {
        checkCancellation(signal);
        const context = parseIdentityContext(negative.context);
        if (!/^[0-9a-f]{64}$/.test(negative.tokenDigest))
          throw new HeimdallError("invalid_argument");
        if (negative.reason === "token_inactive") {
          if (context)
            await this.invalidateSessionVersion(
              context.key,
              context.revision,
              negative.issuer,
              negative.subject,
              signal,
            );
          return;
        }
        if (negative.reason !== "identity_inactive" && negative.reason !== "identity_deleted")
          throw new HeimdallError("invalid_argument");
        await this.invalidateIdentity(
          negative.issuer,
          negative.subject,
          this.now(),
          negative.reason === "identity_deleted" ? "deleted" : "inactive",
          signal,
        );
      },
    };
  }
  identity(issuer: string, subject: string) {
    return identityHash(issuer, subject);
  }
  lock(identity: Buffer) {
    return identityLock(this.productId, this.environment, identity);
  }
  async invalidateSessionVersion(
    key: string,
    revision: string,
    issuer: string,
    subject: string,
    signal?: AbortSignal,
  ) {
    if (
      typeof revision !== "string" ||
      !/^[1-9][0-9]{0,18}(?![\s\S])/.test(revision) ||
      BigInt(revision) > 9223372036854775807n
    )
      throw new HeimdallError("invalid_argument");
    const hash = sessionKeyHash(key);
    const identity = this.identity(issuer, subject);
    return transaction(
      this.pool,
      async (client) => {
        if (this.retainedRuntime) await lockRetentionAdmission(client);
        await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [this.lock(identity)]);
        const removed = await client.query(
          "DELETE FROM heimdall.records WHERE product_id=$1 AND environment=$2 AND kind='session' AND key_hash=$3 AND identity_hash=$4 AND revision=$5",
          [this.productId, this.environment, hash, identity, revision],
        );
        return removed.rowCount === 1;
      },
      signal,
    );
  }
  async isIdentityDenied(issuer: string, subject: string, signal?: AbortSignal) {
    const identity = this.identity(issuer, subject);
    const rows = await query<{ denied: boolean; ready?: boolean }>(
      this.pool,
      this.retainedRuntime
        ? `SELECT readiness.ready, EXISTS(SELECT 1 FROM heimdall.identity_denials WHERE product_id=$7 AND environment=$8 AND identity_hash=$9) AS denied FROM (${this.bound ? boundRetentionSQL : legacyRetentionSQL}) readiness`
        : "SELECT EXISTS(SELECT 1 FROM heimdall.identity_denials WHERE product_id=$1 AND environment=$2 AND identity_hash=$3) AS denied",
      [...(this.retainedRuntime ? retentionArgs : []), this.productId, this.environment, identity],
      false,
      signal,
    );
    if ((this.retainedRuntime && rows[0]?.ready !== true) || typeof rows[0]?.denied !== "boolean")
      throw new HeimdallError("unavailable");
    return rows[0].denied;
  }
  async invalidateIdentity(
    issuer: string,
    subject: string,
    observedAt: number,
    reason: "inactive" | "deleted",
    signal?: AbortSignal,
  ) {
    if (
      !Number.isSafeInteger(observedAt) ||
      observedAt < 0 ||
      !["inactive", "deleted"].includes(reason)
    )
      throw new HeimdallError("invalid_argument");
    const identity = this.identity(issuer, subject);
    return transaction(
      this.pool,
      async (client) => {
        if (this.retainedRuntime) await lockRetentionAdmission(client);
        await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [this.lock(identity)]);
        return this.invalidateLocked(client, issuer, subject, identity, observedAt, reason);
      },
      signal,
    );
  }

  private async invalidateLocked(
    client: PoolClient,
    issuer: string,
    subject: string,
    identity: Buffer,
    observedAt: number,
    reason: "inactive" | "deleted",
  ) {
    await client.query(
      "INSERT INTO heimdall.identity_denials(product_id,environment,identity_hash,observed_at,reason) VALUES($1,$2,$3,$4,$5) ON CONFLICT(product_id,environment,identity_hash) DO UPDATE SET observed_at=GREATEST(identity_denials.observed_at,EXCLUDED.observed_at),reason=CASE WHEN identity_denials.reason='deleted' OR EXCLUDED.reason='deleted' THEN 'deleted' ELSE 'inactive' END",
      [this.productId, this.environment, identity, observedAt, reason],
    );
    if (this.retainedRuntime) await this.invalidateBoundSessions(client, issuer, subject);
    const removed = await client.query(
      "DELETE FROM heimdall.records WHERE product_id=$1 AND environment=$2 AND identity_hash=$3",
      [this.productId, this.environment, identity],
    );
    return removed.rowCount!;
  }

  private async invalidateBoundSessions(client: PoolClient, issuer: string, subject: string) {
    // The retention admission lock keeps the reader protocol fixed through commit.
    // Directory workers share this path with live authentication observations.
    const { rows } = await client.query<{ databaseVersion: number }>(
      'SELECT database_version AS "databaseVersion" FROM heimdall.schema_metadata WHERE singleton',
    );
    const version = rows[0]?.databaseVersion;
    if (version === 4 || version === 5) return;
    if (version !== 6) throw new HeimdallError("unavailable");
    const source = "identity-lifecycle";
    const { rows: cutoffs } = await client.query<{
      result: { revision?: number; replayed?: boolean; code?: string };
    }>("SELECT heimdall_bindings.apply($1::jsonb) AS result", [
      JSON.stringify({
        version: 1,
        op: "revoke",
        productId: this.productId,
        environment: this.environment,
        issuer,
        clientId: source,
        audience: source,
        actor: source,
        targetType: "human",
        targetId: encodeIdentity(issuer, subject),
        operationId: source + ":" + randomUUID(),
      }),
    ]);
    const cutoff = cutoffs[0]?.result;
    if (cutoff?.code === "audit_unavailable") throw new HeimdallError("audit_unavailable");
    if (
      typeof cutoff?.revision !== "number" ||
      !Number.isSafeInteger(cutoff.revision) ||
      cutoff.revision <= 0 ||
      cutoff.replayed !== false
    )
      throw new HeimdallError("unavailable");
  }

  async recordDirectoryDeactivation(
    issuer: string,
    subject: string,
    organizationId: string,
    state: "inactive" | "missing",
    observedAt: number,
    signal: AbortSignal,
  ) {
    if (
      !(signal instanceof AbortSignal) ||
      ![subject, organizationId].every(
        (id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(id),
      ) ||
      !Number.isSafeInteger(observedAt) ||
      observedAt < 0 ||
      (state !== "inactive" && state !== "missing")
    )
      throw new HeimdallError("invalid_argument");
    const reason = state === "missing" ? "deleted" : "inactive";
    const identity = this.identity(issuer, subject);
    return transaction(
      this.pool,
      async (client) => {
        await lockRetentionAdmission(client);
        await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [this.lock(identity)]);
        const recorded = await client.query(
          `INSERT INTO heimdall_directory.deactivations(product_id,environment,identity_hash,issuer,subject,organization_id,observed_at,reason)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT(product_id,environment,identity_hash) DO UPDATE
         SET observed_at=GREATEST(deactivations.observed_at,EXCLUDED.observed_at),
             revision=CASE WHEN deactivations.reactivation_started_at IS NOT NULL OR (deactivations.reason='inactive' AND EXCLUDED.reason='deleted') THEN EXCLUDED.revision ELSE deactivations.revision END,
             completed=deactivations.completed AND NOT (deactivations.reactivation_started_at IS NOT NULL OR (deactivations.reason='inactive' AND EXCLUDED.reason='deleted')),
             cleanup_plan=CASE WHEN deactivations.reactivation_started_at IS NOT NULL OR (deactivations.reason='inactive' AND EXCLUDED.reason='deleted') THEN NULL ELSE deactivations.cleanup_plan END,
             reactivation_started_at=NULL,
             reactivation_released=false,
             reason=CASE WHEN deactivations.reason='deleted' OR EXCLUDED.reason='deleted' THEN 'deleted' ELSE 'inactive' END
         WHERE deactivations.issuer=EXCLUDED.issuer AND deactivations.subject=EXCLUDED.subject
           AND deactivations.organization_id=EXCLUDED.organization_id`,
          [
            this.productId,
            this.environment,
            identity,
            issuer,
            subject,
            organizationId,
            observedAt,
            reason,
          ],
        );
        if (recorded.rowCount !== 1) throw new HeimdallError("conflict");
        return this.invalidateLocked(client, issuer, subject, identity, observedAt, reason);
      },
      signal,
    );
  }
}

function sessionKeyHash(key: string) {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(key))
    throw new HeimdallError("invalid_argument");
  return createHash("sha256").update(key, "ascii").digest();
}
