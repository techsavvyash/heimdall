import type { Pool } from "pg";
import { HeimdallError } from "../errors.js";
import { query, transaction } from "../postgres/query.js";
import { validState } from "./service.js";
import { hexDigest, positive, sameBinding, validBinding, validScope } from "./tuples.js";
import type {
  Binding,
  JournalEntry,
  Operation,
  Receipt,
  Scope,
  Snapshot,
  State,
  Store,
} from "./types.js";

const readiness = `NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'
  AND current_setting('session_replication_role') IN ('origin','local')
  AND EXISTS (SELECT 1 FROM heimdall_rolepolicy.schema_metadata WHERE singleton AND reader_version=1 AND writer_version=1)
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid=to_regclass('heimdall_managed.workspaces') AND tgname='rolepolicy_workspace_guard'
      AND tgenabled IN ('O','A') AND tgfoid=to_regprocedure('heimdall_rolepolicy.guard_workspace()'))
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid=to_regclass('heimdall_rolepolicy.operations') AND tgname='rolepolicy_operation_guard'
      AND tgenabled IN ('O','A') AND tgfoid=to_regprocedure('heimdall_rolepolicy.guard_operation()'))`;
const unavailable = (): never => {
  throw new HeimdallError("unavailable");
};

function scopeValues(scope: Scope) {
  if (!validScope(scope)) throw new HeimdallError("invalid_argument");
  return [scope.productId, scope.environment, scope.workspaceId];
}
function decodeJournal(
  row: { body: Operation; receipt: Receipt | null },
  id: string,
): JournalEntry {
  const { body: operation, receipt } = row;
  if (
    !operation ||
    operation.id !== id ||
    !hexDigest(operation.digest) ||
    !hexDigest(operation.actorHash) ||
    !validBinding(operation.binding) ||
    (operation.action === "migrate"
      ? !operation.previousBinding || !validBinding(operation.previousBinding)
      : operation.previousBinding !== undefined) ||
    !validState(operation.next) ||
    operation.baseRevision !== operation.next.revision - 1 ||
    !Array.isArray(operation.changes) ||
    operation.changes.length > 100 ||
    (receipt &&
      (receipt.operationId !== id ||
        !["confirmed", "failed"].includes(receipt.status) ||
        receipt.revision !==
          (receipt.status === "confirmed" ? operation.next.revision : operation.baseRevision)))
  )
    return unavailable();
  return { operation, receipt };
}
async function load(
  pool: Pool,
  scope: Scope,
  signal?: AbortSignal,
  maintenance = false,
): Promise<Snapshot> {
  const rows = await query<{
    ready: boolean;
    lifecycle: string | null;
    revision: string | null;
    mutation_blocked: boolean | null;
    binding: Binding | null;
    body: State | null;
  }>(
    pool,
    `SELECT ${readiness} AS ready, w.lifecycle,w.revision::text,w.mutation_blocked,p.binding,p.body
  FROM (SELECT 1) seed
  LEFT JOIN heimdall_managed.workspaces w ON (w.product_id,w.environment,w.workspace_id)=($1,$2,$3)
  LEFT JOIN heimdall_rolepolicy.policies p ON (p.product_id,p.environment,p.workspace_id)=(w.product_id,w.environment,w.workspace_id)`,
    scopeValues(scope),
    false,
    signal,
  );
  const [row] = rows;
  if (rows.length !== 1 || !row || row.ready !== true) return unavailable();
  if (row.lifecycle === null) throw new HeimdallError("not_found");
  if (
    (row.lifecycle !== "active" && !(maintenance && row.lifecycle === "suspended")) ||
    typeof row.revision !== "string" ||
    !/^[1-9][0-9]{0,18}$/.test(row.revision) ||
    typeof row.mutation_blocked !== "boolean" ||
    (row.binding === null) !== (row.body === null) ||
    (row.binding && (!validBinding(row.binding) || !row.body || !validState(row.body)))
  )
    return unavailable();
  return {
    workspaceRevision: row.revision,
    blocked: row.mutation_blocked,
    binding: row.binding,
    state: row.body,
  };
}

function requirePinned(snapshot: Snapshot, binding: Binding): void {
  if (!sameBinding(snapshot.binding, binding) || !snapshot.state) unavailable();
}

export function postgresRolePolicyStore(pool: Pool): Store & {
  requireBinding(
    scope: Scope,
    binding: Binding,
    revision: string,
    signal: AbortSignal,
  ): Promise<void>;
} {
  return {
    load: (scope, signal) => load(pool, scope, signal),
    loadMaintenance: (scope, signal) => load(pool, scope, signal, true),
    async ready(scope, binding, signal) {
      if (!validBinding(binding)) throw new HeimdallError("invalid_argument");
      const snapshot = await load(pool, scope, signal);
      if (snapshot.blocked) unavailable();
      requirePinned(snapshot, binding);
    },
    async requireBinding(scope, binding, revision, signal) {
      if (!validBinding(binding) || !/^[1-9][0-9]{0,18}(?![\s\S])/.test(revision))
        throw new HeimdallError("invalid_argument");
      const snapshot = await load(pool, scope, signal, true);
      requirePinned(snapshot, binding);
      // The operation's own lifecycle/gate rules still apply. Scope the check to its CAS snapshot.
      if (snapshot.workspaceRevision !== revision) throw new HeimdallError("conflict");
    },
    async find(scope, id, signal) {
      if (!hexDigest(id)) throw new HeimdallError("invalid_argument");
      const rows = await query<{ ready: boolean; body: Operation | null; receipt: Receipt | null }>(
        pool,
        `SELECT ${readiness} AS ready,o.body,o.receipt FROM (SELECT 1) seed
        LEFT JOIN heimdall_rolepolicy.operations o ON (o.product_id,o.environment,o.workspace_id,o.operation_id)=($1,$2,$3,$4)`,
        [...scopeValues(scope), id],
        false,
        signal,
      );
      const [row] = rows;
      if (rows.length !== 1 || !row || row.ready !== true) return unavailable();
      return row.body === null ? null : decodeJournal({ body: row.body, receipt: row.receipt }, id);
    },
    async begin(scope, workspaceRevision, operation, signal) {
      const keys = scopeValues(scope);
      const maintenance = operation.action === "initialize" || operation.action === "migrate";
      try {
        await transaction(
          pool,
          async (tx) => {
            const updated = await tx.query(
              `UPDATE heimdall_managed.workspaces SET mutation_blocked=true
             WHERE (product_id,environment,workspace_id)=($1,$2,$3)
               AND (lifecycle='active' OR ($5::boolean AND lifecycle='suspended'))
               AND NOT mutation_blocked AND revision=$4::bigint AND ${readiness}`,
              [...keys, workspaceRevision, maintenance],
            );
            if (updated.rowCount !== 1) throw new HeimdallError("conflict");
            const inserted = await tx.query(
              `INSERT INTO heimdall_rolepolicy.operations (product_id,environment,workspace_id,operation_id,body)
             SELECT $1,$2,$3,$4,$5::jsonb WHERE
             ($6::bigint=0 AND NOT EXISTS (SELECT 1 FROM heimdall_rolepolicy.policies WHERE
                (product_id,environment,workspace_id)=($1,$2,$3))) OR
             EXISTS (SELECT 1 FROM heimdall_rolepolicy.policies WHERE
                (product_id,environment,workspace_id)=($1,$2,$3) AND revision=$6::bigint AND binding=$7::jsonb)`,
              [
                ...keys,
                operation.id,
                JSON.stringify(operation),
                operation.baseRevision,
                JSON.stringify(operation.previousBinding ?? operation.binding),
              ],
            );
            if (inserted.rowCount !== 1) throw new HeimdallError("conflict");
          },
          signal,
        );
      } catch (error) {
        if (error instanceof HeimdallError && error.code === "outcome_unknown")
          throw new HeimdallError("outcome_unknown", operation.id);
        throw error;
      }
    },
    async finish(scope, operation, status, signal) {
      const keys = scopeValues(scope);
      const revision = status === "confirmed" ? operation.next.revision : operation.baseRevision;
      if (!positive(operation.next.revision)) return unavailable();
      const receipt: Receipt = {
        operationId: operation.id,
        status,
        revision,
        ...(operation.roleId === undefined ? {} : { roleId: operation.roleId }),
      };
      try {
        return await transaction(
          pool,
          async (tx) => {
            const locked = await tx.query<{ mutation_blocked: boolean }>(
              `SELECT mutation_blocked FROM heimdall_managed.workspaces
             WHERE (product_id,environment,workspace_id)=($1,$2,$3) AND lifecycle IN ('active','suspended')
               AND ${readiness} FOR UPDATE`,
              keys,
            );
            if (locked.rows.length !== 1) return unavailable();
            const saved = await tx.query<{ receipt: Receipt | null }>(
              `SELECT receipt FROM heimdall_rolepolicy.operations
             WHERE (product_id,environment,workspace_id,operation_id)=($1,$2,$3,$4) AND body=$5::jsonb`,
              [...keys, operation.id, JSON.stringify(operation)],
            );
            if (saved.rows.length !== 1) return unavailable();
            if (saved.rows[0]!.receipt) return saved.rows[0]!.receipt;
            if (!locked.rows[0]!.mutation_blocked) return unavailable();
            if (status === "confirmed") {
              const policy = await tx.query(
                `INSERT INTO heimdall_rolepolicy.policies (product_id,environment,workspace_id,binding,revision,body)
               VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb)
               ON CONFLICT (product_id,environment,workspace_id) DO UPDATE SET binding=EXCLUDED.binding,revision=EXCLUDED.revision,body=EXCLUDED.body
               WHERE policies.revision=$7 AND policies.binding=$8::jsonb`,
                [
                  ...keys,
                  JSON.stringify(operation.binding),
                  operation.next.revision,
                  JSON.stringify(operation.next),
                  operation.baseRevision,
                  JSON.stringify(operation.previousBinding ?? operation.binding),
                ],
              );
              if (policy.rowCount !== 1) return unavailable();
            }
            const confirmed = await tx.query(
              `UPDATE heimdall_rolepolicy.operations SET receipt=$5::jsonb
             WHERE (product_id,environment,workspace_id,operation_id)=($1,$2,$3,$4) AND receipt IS NULL`,
              [...keys, operation.id, JSON.stringify(receipt)],
            );
            if (confirmed.rowCount !== 1) return unavailable();
            const gate = await tx.query(
              `UPDATE heimdall_managed.workspaces SET mutation_blocked=false
             WHERE (product_id,environment,workspace_id)=($1,$2,$3) AND mutation_blocked`,
              keys,
            );
            if (gate.rowCount !== 1) return unavailable();
            return receipt;
          },
          signal,
        );
      } catch (error) {
        if (error instanceof HeimdallError && error.code === "outcome_unknown")
          throw new HeimdallError("outcome_unknown", operation.id);
        throw error;
      }
    },
  };
}

export async function checkRolePolicyReadiness(pool: Pool, signal: AbortSignal): Promise<void> {
  const rows = await query<{ ready: boolean }>(
    pool,
    `SELECT ${readiness} AS ready`,
    [],
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) unavailable();
}
