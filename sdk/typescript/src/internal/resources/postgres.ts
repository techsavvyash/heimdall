import type { Pool } from "pg";
import { HeimdallError } from "../errors.js";
import { query, transaction } from "../postgres/query.js";
import { canonicalUser, digest, revision, timestamp, token } from "./state.js";
import type { Command, Incarnation, Operation, ResourceScope, Store } from "./types.js";

function unavailable(): never {
  throw new HeimdallError("unavailable");
}

const scopeKeys = (scope: ResourceScope) => [scope.productId, scope.environment];
const resourceKeys = (scope: ResourceScope, resource: Incarnation) => [
  ...scopeKeys(scope),
  resource.workspaceId,
  resource.type,
  resource.id,
  resource.incarnation,
];

type OperationRow = {
  product_id: string;
  environment: string;
  workspace_id: string;
  operation_id: string;
  request_digest: string;
  gate_revision: string;
  state: Operation["state"];
  command: Command;
};

function operation(row: OperationRow, scope: ResourceScope, id: string): Operation {
  if (
    !row ||
    row.product_id !== scope.productId ||
    row.environment !== scope.environment ||
    row.operation_id !== id ||
    !digest(id) ||
    !digest(row.request_digest) ||
    !revision(row.gate_revision) ||
    !["dispatching", "confirmed", "completed"].includes(row.state) ||
    !row.command ||
    !row.command.resource ||
    row.command.resource.workspaceId !== row.workspace_id
  )
    unavailable();
  return {
    operationId: row.operation_id,
    requestDigest: row.request_digest,
    gateRevision: row.gate_revision,
    state: row.state,
    command: row.command,
  };
}

export function createResourceStore(pool: Pool): Store {
  if (!pool || typeof pool.connect !== "function") throw new HeimdallError("invalid_argument");
  async function read<Row>(text: string, args: unknown[], signal: AbortSignal): Promise<Row> {
    const rows = await query<Row & { ready: boolean }>(pool, text, args, false, signal);
    if (rows.length !== 1 || rows[0]?.ready !== true) unavailable();
    return rows[0];
  }
  return {
    async ready(signal) {
      await read("SELECT heimdall_resources.ready() AS ready", [], signal);
    },
    async gate(scope, workspace, signal) {
      const row = await read<{
        workspace_id: string | null;
        lifecycle: string | null;
        mutation_blocked: boolean | null;
        revision: string | null;
      }>(
        `SELECT heimdall_resources.ready() AS ready,w.workspace_id,w.lifecycle,w.mutation_blocked,w.revision::text
          FROM (SELECT 1) AS seed LEFT JOIN heimdall_managed.workspaces AS w
          ON (w.product_id,w.environment,w.workspace_id)=($1,$2,$3)`,
        [...scopeKeys(scope), workspace],
        signal,
      );
      if (
        row.workspace_id === null &&
        row.lifecycle === null &&
        row.mutation_blocked === null &&
        row.revision === null
      )
        return null;
      if (
        row.workspace_id !== workspace ||
        typeof row.mutation_blocked !== "boolean" ||
        !revision(row.revision) ||
        row.lifecycle === null ||
        !["active", "suspended", "pending", "tombstoned"].includes(row.lifecycle)
      )
        unavailable();
      return { lifecycle: row.lifecycle, blocked: row.mutation_blocked, revision: row.revision };
    },
    async incarnation(scope, resource, signal) {
      const row = await read<{
        pin: string | null;
        creator: string | null;
        retired: boolean | null;
      }>(
        `SELECT heimdall_resources.ready() AS ready,r.pin,r.creator,r.retired
          FROM (SELECT 1) AS seed LEFT JOIN heimdall_resources.incarnations AS r
          ON (r.product_id,r.environment,r.workspace_id,r.resource_type,r.resource_id,r.incarnation)=($1,$2,$3,$4,$5,$6)`,
        resourceKeys(scope, resource),
        signal,
      );
      if (row.pin === null && row.creator === null && row.retired === null) return null;
      if (
        !digest(row.pin) ||
        typeof row.retired !== "boolean" ||
        (row.creator !== null && !canonicalUser(row.creator))
      )
        unavailable();
      return { pin: row.pin, retired: row.retired, creator: row.creator };
    },
    async businessId(scope, workspace, type, incarnation, signal) {
      const row = await read<{ resource_id: string | null }>(
        `SELECT heimdall_resources.ready() AS ready,r.resource_id
          FROM (SELECT 1) AS seed LEFT JOIN heimdall_resources.incarnations AS r
          ON (r.product_id,r.environment,r.workspace_id,r.resource_type,r.incarnation)=($1,$2,$3,$4,$5)
             AND NOT r.retired`,
        [...scopeKeys(scope), workspace, type, incarnation],
        signal,
      );
      if (row.resource_id !== null && !token(row.resource_id)) unavailable();
      return row.resource_id;
    },
    async assignment(scope, resource, relation, subject, signal) {
      const row = await read<{
        edge_subject: string | null;
        expires_at: string | null;
      }>(
        `SELECT heimdall_resources.ready() AS ready,a.edge_subject,a.expires_at::text
          FROM (SELECT 1) AS seed LEFT JOIN heimdall_resources.assignments AS a
          ON (a.product_id,a.environment,a.workspace_id,a.resource_type,a.resource_id,a.incarnation,a.relation,a.edge_subject)
             =($1,$2,$3,$4,$5,$6,$7,$8)`,
        [...resourceKeys(scope, resource), relation, subject],
        signal,
      );
      if (row.edge_subject === null && row.expires_at === null) return null;
      const expiresAt = row.expires_at === null ? null : Number(row.expires_at);
      if (
        row.edge_subject !== subject ||
        (expiresAt !== null && (!timestamp(expiresAt) || String(expiresAt) !== row.expires_at))
      )
        unavailable();
      return { expiresAt };
    },
    async find(scope, id, signal, workspace) {
      const row = await read<{ receipt: OperationRow | null }>(
        `SELECT heimdall_resources.ready() AS ready,
          CASE WHEN o.operation_id IS NOT NULL THEN to_jsonb(o) || jsonb_build_object('gate_revision',o.gate_revision::text) END AS receipt
          FROM (SELECT 1) AS seed LEFT JOIN heimdall_resources.operations AS o
          ON (o.product_id,o.environment,o.operation_id)=($1,$2,$3)
           AND ($4::text IS NULL OR o.workspace_id=$4)`,
        [...scopeKeys(scope), id, workspace ?? null],
        signal,
      );
      return row.receipt === null ? null : operation(row.receipt, scope, id);
    },
    async reserve(scope, gateRevision, id, requestDigest, command, signal) {
      return transaction(
        pool,
        async (client) => {
          await client.query("SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'");
          const result = await client.query<{ claimed: boolean; receipt: OperationRow }>(
            "SELECT claimed,receipt FROM heimdall_resources.reserve($1,$2,$3,$4,$5,$6,$7::jsonb)",
            [
              ...scopeKeys(scope),
              command.resource.workspaceId,
              gateRevision,
              id,
              requestDigest,
              JSON.stringify(command),
            ],
          );
          if (result.rows.length !== 1 || typeof result.rows[0]?.claimed !== "boolean")
            unavailable();
          const row = result.rows[0];
          return { claimed: row.claimed, operation: operation(row.receipt, scope, id) };
        },
        signal,
      );
    },
    async confirm(scope, operation, proof, signal) {
      await change("confirm", scope, operation, signal, proof);
    },
    async complete(scope, operation, signal) {
      await change("complete", scope, operation, signal);
    },
  };

  async function change(
    kind: "confirm" | "complete",
    scope: ResourceScope,
    operation: Operation,
    signal: AbortSignal,
    proof?: string | null,
  ) {
    const workspace = operation.command.resource.workspaceId;
    if (!token(workspace) || !revision(operation.gateRevision) || !digest(operation.operationId))
      unavailable();
    await transaction(
      pool,
      async (client) => {
        await client.query("SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'");
        const args = [
          ...scopeKeys(scope),
          workspace,
          operation.gateRevision,
          operation.operationId,
        ];
        if (kind === "confirm") {
          await client.query("SELECT heimdall_resources.confirm($1,$2,$3,$4,$5,$6)", [
            ...args,
            proof ?? null,
          ]);
        } else {
          await client.query("SELECT heimdall_resources.complete($1,$2,$3,$4,$5)", args);
        }
      },
      signal,
    );
  }
}
