import type { Pool, PoolClient } from "pg";
import { hashSecret, type BindingScope } from "../binding.js";
import { checkCancellation } from "../errors.js";
import { readSnapshot, transaction } from "../postgres/query.js";
import { familyId, openTokens, sha256, subjectPrincipal } from "./codec.js";
import { dependency, millis, unavailable } from "./policy.js";
import type { Deployment, Options, ProviderCleanupStatus } from "./types.js";

const batchSize = 8;

type Job = {
  familyId: string;
  clientId: string;
  principal: string;
  revision: number;
  digest: string;
  envelope: string;
  successor: boolean;
  uncertain: boolean;
};
type Batch = { jobs: Job[]; unknown: boolean; waiting: boolean };
type Capture = { familyId: string; revision: number; attempt: string; predecessor: string };

async function cleanupStorage(
  pool: Pool,
  operation: "read_refresh_cleanup" | "capture_refresh_successor" | "record_refresh_cleanup",
  fields: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const execute = async (client: PoolClient) => {
    await client.query("SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'");
    checkCancellation(signal);
    const result = await client.query<{ result: unknown }>(
      `SELECT heimdall_bindings.${operation}($1::jsonb) AS result`,
      [JSON.stringify({ ...fields, version: 1 })],
    );
    if (result.rows.length !== 1) throw unavailable();
    return result.rows[0]?.result;
  };
  return operation === "read_refresh_cleanup"
    ? readSnapshot(pool, execute, signal, "read committed")
    : transaction(pool, execute, signal);
}

export async function captureSuccessor(
  pool: Pool,
  scope: BindingScope,
  reserved: Capture,
  digest: string,
  envelope: string,
  signal: AbortSignal,
) {
  const saved = await cleanupStorage(
    pool,
    "capture_refresh_successor",
    { ...scope, ...reserved, attempt: hashSecret(reserved.attempt), digest, envelope },
    signal,
  );
  if (saved !== true) throw unavailable();
}

function readBatch(raw: unknown): Batch {
  if (!raw || typeof raw !== "object") throw unavailable();
  const batch = raw as Batch;
  if (
    typeof batch.unknown !== "boolean" ||
    typeof batch.waiting !== "boolean" ||
    !Array.isArray(batch.jobs) ||
    batch.jobs.length > batchSize + 1
  )
    throw unavailable();
  return batch;
}

export async function checkRefreshCleanup(pool: Pool, scope: Deployment, signal: AbortSignal) {
  readBatch(
    await cleanupStorage(pool, "read_refresh_cleanup", { ...scope, clientIds: [] }, signal),
  );
}

export async function runRefreshCleanup(
  pool: Pool,
  scope: Deployment,
  cipher: Options["cipher"],
  revokeRefresh: NonNullable<Options["revokeRefresh"]>,
  clientIds: readonly string[],
  operationId: string | undefined,
  signal: AbortSignal,
): Promise<ProviderCleanupStatus> {
  const batch = readBatch(
    await cleanupStorage(
      pool,
      "read_refresh_cleanup",
      { ...scope, clientIds, operationId },
      signal,
    ),
  );
  const results = await Promise.all(
    batch.jobs.slice(0, batchSize).map(async (job): Promise<ProviderCleanupStatus> => {
      try {
        if (
          !job ||
          !familyId(job.familyId) ||
          !clientIds.includes(job.clientId) ||
          !millis(job.revision) ||
          typeof job.successor !== "boolean" ||
          typeof job.uncertain !== "boolean" ||
          (job.successor && job.uncertain)
        )
          return "pending";
        const binding = { ...scope, clientId: job.clientId };
        const revision = job.revision + Number(job.successor);
        let outcome: "confirmed" | "unknown" | undefined;
        try {
          const stored = openTokens(cipher, binding, job.familyId, revision, job.envelope);
          const refresh = stored.refreshToken;
          if (
            !refresh ||
            sha256(refresh) !== job.digest ||
            subjectPrincipal(scope, stored.providerSubject) !== job.principal
          )
            throw unavailable();
          await dependency(signal, (s) => revokeRefresh(binding, refresh, s));
          outcome = job.uncertain ? "unknown" : "confirmed";
        } catch {
          // Track attempted work so a failed grant cannot starve later ones.
        }
        const saved = await cleanupStorage(
          pool,
          "record_refresh_cleanup",
          {
            ...binding,
            familyId: job.familyId,
            revision: job.revision,
            digest: job.digest,
            outcome,
          },
          signal,
        );
        return saved === true ? (outcome ?? "pending") : "pending";
      } catch {
        return "pending";
      }
    }),
  );
  checkCancellation(signal);
  if (batch.waiting || batch.jobs.length > batchSize || results.includes("pending"))
    return "pending";
  return batch.unknown || results.includes("unknown") ? "unknown" : "confirmed";
}
