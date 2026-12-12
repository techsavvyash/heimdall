import type { Pool, PoolClient } from "pg";
import { PostgresBindings } from "../binding.js";
import { checkCancellation, errorCodes, HeimdallError } from "../errors.js";
import { readSnapshot, transaction } from "../postgres/query.js";
import type { AgentScope, WorkloadInvocation } from "./types.js";

type Row = Record<string, unknown>;
type Assignment = Omit<WorkloadInvocation, "senderBinding"> & { executionDigest: string };

export class AgentStore {
  constructor(
    private readonly pool: Pool,
    private readonly scope: AgentScope,
    private readonly organizationId: string,
  ) {}

  async apply(fields: Row, signal: AbortSignal) {
    const payload = JSON.stringify({
      ...fields,
      ...this.scope,
      providerOrganization: this.organizationId,
      version: 1,
    });
    const write = ["manage", "begin", "claim", "issue", "claimCleanup", "confirmCleanup"].includes(
      String(fields.op),
    );
    const statement = async (client: PoolClient) => {
      await client.query(
        "SET LOCAL synchronous_commit='on'; SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'; SET LOCAL idle_in_transaction_session_timeout='5s'",
      );
      checkCancellation(signal);
      return (
        await client.query<{ result: unknown }>(
          "SELECT heimdall_agents.apply($1::jsonb) AS result",
          [payload],
        )
      ).rows[0]?.result;
    };
    let result: unknown;
    try {
      result = write
        ? await transaction(this.pool, statement, signal)
        : await readSnapshot(this.pool, statement, signal, "read committed");
    } catch (e) {
      if (e instanceof HeimdallError && e.code === "outcome_unknown" && fields.op === "manage")
        throw new HeimdallError(e.code, String(fields.operationId));
      throw e;
    }
    if (typeof result !== "object" || result === null || Array.isArray(result))
      throw new HeimdallError("unavailable");
    const row = result as Row;
    if (row.code !== undefined) {
      const code = errorCodes.find((value) => value === row.code);
      throw new HeimdallError(
        code ?? "unavailable",
        code === "outcome_unknown" && typeof fields.operationId === "string"
          ? fields.operationId
          : undefined,
      );
    }
    return row;
  }

  bindings(assignment: Assignment, inspect?: (row: Row) => void): PostgresBindings {
    const { clientId, audience } = assignment;
    return new PostgresBindings(
      this.pool,
      { ...this.scope, clientId, audience },
      async (binding, signal) => {
        const result = await this.apply(
          { ...this.execution(assignment), op: binding.op, binding },
          signal,
        );
        inspect?.(result);
        return result;
      },
    );
  }

  execution(assignment: Assignment) {
    const { clientId, audience, workloadId, spiffeId, executionId, credentialId, executionDigest } =
      assignment;
    return {
      clientId,
      audience,
      workloadId,
      spiffeId,
      executionId,
      credentialId,
      executionDigest,
      executionUntil: assignment.expiresAt,
    };
  }
}
