import type { Pool, PoolClient } from "pg";
import { HeimdallError, checkCancellation } from "../errors.js";
import { readSnapshot, transaction } from "../postgres/query.js";
import { decodeState } from "./state.js";
import type {
  ExecutionRecord,
  GrantRecord,
  InstructionRecord,
  OperationReceipt,
  Scope,
  Snapshot,
  StateRecord,
  Store,
  WriteSnapshot,
} from "./types.js";
import { identifier, positive, unavailable } from "./validation.js";

async function prepare(client: PoolClient, signal: AbortSignal): Promise<void> {
  await client.query(
    "SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'; SET LOCAL idle_in_transaction_session_timeout='5s'",
  );
  checkCancellation(signal);
  const result = await client.query<{ ready: boolean }>(`
    SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
      AND reader_version = 1 AND writer_version = 1 AS ready
    FROM heimdall_delegation.schema_metadata WHERE singleton
  `);
  if (result.rows.length !== 1 || result.rows[0]?.ready !== true) unavailable();
}

class PostgresSnapshot implements WriteSnapshot {
  readonly prefix: readonly string[];

  constructor(
    readonly client: PoolClient,
    scope: Scope,
    readonly signal: AbortSignal,
  ) {
    this.prefix = [scope.productId, scope.environment, scope.workspaceId];
  }

  get(kind: "grant", id: string): Promise<GrantRecord | undefined>;
  get(kind: "instruction", id: string): Promise<InstructionRecord | undefined>;
  get(kind: "execution", id: string): Promise<ExecutionRecord | undefined>;
  async get(kind: StateRecord["kind"], id: string): Promise<StateRecord | undefined> {
    checkCancellation(this.signal);
    const rows = await this.client.query<{ body: unknown }>(
      `SELECT body FROM heimdall_delegation.records
       WHERE product_id=$1 AND environment=$2 AND workspace_id=$3 AND kind=$4 AND id=$5`,
      [...this.prefix, kind, id],
    );
    const row = rows.rows[0];
    return row === undefined ? undefined : decodeState(row.body, kind, id);
  }

  async put(record: StateRecord, previousRevision: number): Promise<void> {
    checkCancellation(this.signal);
    const fields = [
      ...this.prefix,
      record.kind,
      record.id,
      record.revision,
      JSON.stringify(record),
    ];
    const sql =
      previousRevision === 0
        ? `INSERT INTO heimdall_delegation.records
             (product_id, environment, workspace_id, kind, id, revision, body)
             VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT DO NOTHING`
        : `UPDATE heimdall_delegation.records SET revision=$6, body=$7::jsonb
             WHERE product_id=$1 AND environment=$2 AND workspace_id=$3
               AND kind='grant' AND kind=$4 AND id=$5 AND revision=$8`;
    const result = await this.client.query(
      sql,
      previousRevision === 0 ? fields : [...fields, previousRevision],
    );
    if (result.rowCount !== 1) throw new HeimdallError("conflict");
  }
}

export class PostgresStore implements Store {
  constructor(readonly pool: Pool) {}

  read<T>(
    scope: Scope,
    signal: AbortSignal,
    action: (snapshot: Snapshot) => Promise<T>,
  ): Promise<T> {
    return readSnapshot(
      this.pool,
      async (client) => {
        await prepare(client, signal);
        return action(new PostgresSnapshot(client, scope, signal));
      },
      signal,
    );
  }

  async write(
    scope: Scope,
    operationId: string,
    digest: string,
    signal: AbortSignal,
    action: (snapshot: WriteSnapshot) => Promise<OperationReceipt>,
  ): Promise<OperationReceipt> {
    try {
      return await transaction(
        this.pool,
        async (client) => {
          await prepare(client, signal);
          const snapshot = new PostgresSnapshot(client, scope, signal);
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 74162403))", [
            snapshot.prefix.join("/"),
          ]);
          checkCancellation(signal);
          const operation = [...snapshot.prefix, operationId];
          const existing = await client.query<{
            digest: string;
            kind: OperationReceipt["kind"];
            id: string;
            revision: string;
          }>(
            `SELECT digest, kind, id, revision::text FROM heimdall_delegation.operation_receipts
             WHERE product_id=$1 AND environment=$2 AND workspace_id=$3 AND operation_id=$4`,
            operation,
          );
          const prior = existing.rows[0];
          if (prior !== undefined) {
            if (prior.digest !== digest) throw new HeimdallError("conflict");
            const revision = Number(prior.revision);
            if (
              !["grant", "instruction", "execution"].includes(prior.kind) ||
              !identifier(prior.id) ||
              !positive(revision)
            )
              unavailable();
            return { kind: prior.kind, id: prior.id, revision };
          }
          const receipt = await action(snapshot);
          checkCancellation(signal);
          await client.query(
            `INSERT INTO heimdall_delegation.operation_receipts
             (product_id, environment, workspace_id, operation_id, digest, kind, id, revision)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [...operation, digest, receipt.kind, receipt.id, receipt.revision],
          );
          return receipt;
        },
        signal,
      );
    } catch (error) {
      if (error instanceof HeimdallError && error.code === "outcome_unknown")
        throw new HeimdallError("outcome_unknown", operationId);
      throw error;
    }
  }
}
