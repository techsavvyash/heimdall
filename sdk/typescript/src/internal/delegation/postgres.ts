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

type Kind = StateRecord["kind"];

interface Observation {
  readonly kind: Kind;
  readonly id: string;
  readonly revision: number;
}

interface PendingWrite {
  readonly record: StateRecord;
  readonly previousRevision: number;
  readonly checkDeadline?: () => void;
}

class StagedSnapshot implements WriteSnapshot {
  readonly #observed = new Map<
    string,
    { reference: Observation; record: StateRecord | undefined }
  >();
  readonly writes: PendingWrite[] = [];

  constructor(
    readonly load: (kind: Kind, id: string) => Promise<StateRecord | undefined>,
    readonly signal: AbortSignal,
  ) {}

  get observations(): Observation[] {
    return [...this.#observed.values()].map(({ reference }) => reference);
  }

  get(kind: "grant", id: string): Promise<GrantRecord | undefined>;
  get(kind: "instruction", id: string): Promise<InstructionRecord | undefined>;
  get(kind: "execution", id: string): Promise<ExecutionRecord | undefined>;
  async get(kind: Kind, id: string): Promise<StateRecord | undefined> {
    checkCancellation(this.signal);
    const staged = this.writes.findLast(({ record }) => record.kind === kind && record.id === id);
    if (staged !== undefined) return staged.record;
    const key = kind + ":" + id;
    const prior = this.#observed.get(key);
    if (prior !== undefined) return prior.record;
    const record = await this.load(kind, id);
    this.#observed.set(key, { reference: { kind, id, revision: record?.revision ?? 0 }, record });
    return record;
  }

  async put(
    record: StateRecord,
    previousRevision: number,
    checkDeadline?: () => void,
  ): Promise<void> {
    checkCancellation(this.signal);
    this.writes.push({
      record,
      previousRevision,
      ...(checkDeadline === undefined ? {} : { checkDeadline }),
    });
  }
}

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

async function matches(
  client: PoolClient,
  prefix: readonly string[],
  observations: readonly Observation[],
): Promise<boolean> {
  const result = await client.query<{ matches: boolean }>(
    `SELECT NOT EXISTS (
      SELECT 1
      FROM jsonb_to_recordset($4::jsonb) AS expected(kind text, id text, revision bigint)
      LEFT JOIN heimdall_delegation.records AS live
        ON live.product_id=$1 AND live.environment=$2 AND live.workspace_id=$3
          AND live.kind=expected.kind AND live.id=expected.id
      WHERE coalesce(live.revision, 0) <> expected.revision
    ) AS matches`,
    [...prefix, JSON.stringify(observations)],
  );
  if (result.rows.length !== 1 || typeof result.rows[0]?.matches !== "boolean") unavailable();
  return result.rows[0].matches;
}

async function priorReceipt(
  client: PoolClient,
  operation: readonly string[],
  digest: string,
): Promise<OperationReceipt | undefined> {
  const existing = await client.query<{
    digest: string;
    kind: Kind;
    id: string;
    revision: string;
  }>(
    `SELECT digest, kind, id, revision::text FROM heimdall_delegation.operation_receipts
     WHERE product_id=$1 AND environment=$2 AND workspace_id=$3 AND operation_id=$4`,
    [...operation],
  );
  const prior = existing.rows[0];
  if (prior === undefined) return undefined;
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

async function applyWrite(
  client: PoolClient,
  prefix: readonly string[],
  { record, previousRevision }: PendingWrite,
): Promise<void> {
  const fields = [...prefix, record.kind, record.id, record.revision, JSON.stringify(record)];
  const sql =
    previousRevision === 0
      ? `INSERT INTO heimdall_delegation.records
           (product_id, environment, workspace_id, kind, id, revision, body)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT DO NOTHING`
      : `UPDATE heimdall_delegation.records SET revision=$6, body=$7::jsonb
           WHERE product_id=$1 AND environment=$2 AND workspace_id=$3
             AND kind='grant' AND kind=$4 AND id=$5 AND revision=$8`;
  const result = await client.query(
    sql,
    previousRevision === 0 ? fields : [...fields, previousRevision],
  );
  if (result.rowCount !== 1) throw new HeimdallError("conflict");
}

export class PostgresStore implements Store {
  constructor(readonly pool: Pool) {}

  async ready(signal: AbortSignal) {
    return this.#read(signal, async (client) => {
      const result = await client.query<{
        ready: boolean;
      }>(`SELECT has_table_privilege('heimdall_delegation.records','SELECT') AND
     has_table_privilege('heimdall_delegation.records','INSERT') AND
     has_table_privilege('heimdall_delegation.records','UPDATE') AND
     has_table_privilege('heimdall_delegation.operation_receipts','SELECT') AND
     has_table_privilege('heimdall_delegation.operation_receipts','INSERT') AS ready`);
      if (result.rows[0]?.ready !== true) unavailable();
    });
  }

  async read<T>(
    scope: Scope,
    signal: AbortSignal,
    action: (snapshot: Snapshot) => Promise<T>,
  ): Promise<T> {
    const prefix = [scope.productId, scope.environment, scope.workspaceId];
    const staged = this.#stage(prefix, signal);
    const result = await action(staged);
    const valid = await this.#read(signal, (client) =>
      matches(client, prefix, staged.observations),
    );
    if (!valid) unavailable();
    return result;
  }

  async write(
    scope: Scope,
    operationId: string,
    digest: string,
    signal: AbortSignal,
    action: (snapshot: WriteSnapshot) => Promise<OperationReceipt>,
  ): Promise<OperationReceipt> {
    const prefix = [scope.productId, scope.environment, scope.workspaceId];
    const operation = [...prefix, operationId];
    const existing = await this.#read(signal, (client) => priorReceipt(client, operation, digest));
    if (existing !== undefined) return existing;
    const staged = this.#stage(prefix, signal);
    const receipt = await action(staged);
    try {
      return await transaction(
        this.pool,
        async (client) => {
          await prepare(client, signal);
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 74162403))", [
            prefix.join("/"),
          ]);
          checkCancellation(signal);
          const prior = await priorReceipt(client, operation, digest);
          if (prior !== undefined) return prior;
          if (!(await matches(client, prefix, staged.observations)))
            throw new HeimdallError("conflict");
          for (const change of staged.writes) {
            checkCancellation(signal);
            change.checkDeadline?.();
            await applyWrite(client, prefix, change);
          }
          checkCancellation(signal);
          await client.query(
            `INSERT INTO heimdall_delegation.operation_receipts
             (product_id, environment, workspace_id, operation_id, digest, kind, id, revision)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [...operation, digest, receipt.kind, receipt.id, receipt.revision],
          );
          for (const change of staged.writes) change.checkDeadline?.();
          checkCancellation(signal);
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

  #stage(prefix: readonly string[], signal: AbortSignal): StagedSnapshot {
    return new StagedSnapshot(
      (kind, id) =>
        this.#read(signal, async (client) => {
          const result = await client.query<{ body: unknown }>(
            `SELECT body FROM heimdall_delegation.records
             WHERE product_id=$1 AND environment=$2 AND workspace_id=$3 AND kind=$4 AND id=$5`,
            [...prefix, kind, id],
          );
          const row = result.rows[0];
          return row === undefined ? undefined : decodeState(row.body, kind, id);
        }),
      signal,
    );
  }

  #read<T>(signal: AbortSignal, action: (client: PoolClient) => Promise<T>): Promise<T> {
    return readSnapshot(
      this.pool,
      async (client) => {
        await prepare(client, signal);
        return action(client);
      },
      signal,
    );
  }
}
