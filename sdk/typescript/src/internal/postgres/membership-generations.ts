import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { HeimdallError } from "../errors.js";
import { decodeIdentity } from "../identity-encoding.js";
import { query } from "./query.js";
import { managedChecksum, membershipGenerationReadinessSQL, retentionArgs } from "./readiness.js";

type MembershipScope = {
  productId: string;
  environment: string;
  workspaceId: string;
  principal: string;
};

export async function checkMembershipGenerationReadiness(pool: Pool, signal?: AbortSignal) {
  const rows = await query<{ ready: boolean }>(
    pool,
    membershipGenerationReadinessSQL,
    [...retentionArgs, managedChecksum],
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}

type GenerationRow = {
  ready: boolean;
  lifecycle: string | null;
  mutation_blocked: boolean | null;
  generation: string | null;
  active: boolean | null;
  denied: boolean;
};

// The caller still verifies the principal and checks the authoritative graph.
export async function readMembershipGeneration(
  pool: Pool,
  scope: MembershipScope,
  signal?: AbortSignal,
): Promise<number> {
  if (
    !scope ||
    typeof scope.productId !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}(?![\s\S])/.test(scope.productId) ||
    typeof scope.environment !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}(?![\s\S])/.test(scope.environment) ||
    typeof scope.workspaceId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(scope.workspaceId)
  )
    throw new HeimdallError("invalid_argument");
  try {
    decodeIdentity(scope.principal);
  } catch {
    throw new HeimdallError("invalid_argument");
  }
  const hash = createHash("sha256").update(scope.principal).digest();
  const rows = await query<GenerationRow>(
    pool,
    `SELECT admission.ready,w.lifecycle,w.mutation_blocked,g.generation::text,g.active,
 EXISTS(SELECT 1 FROM heimdall.identity_denials n WHERE (n.product_id,n.environment,n.identity_hash)=($8,$9,$11)) AS denied
 FROM (${membershipGenerationReadinessSQL}) admission
 LEFT JOIN heimdall_managed.workspaces w ON (w.product_id,w.environment,w.workspace_id)=($8,$9,$10)
 LEFT JOIN heimdall_managed.membership_generations g
 ON (g.product_id,g.environment,g.workspace_id,g.identity_hash)=($8,$9,$10,$11)`,
    [
      ...retentionArgs,
      managedChecksum,
      scope.productId,
      scope.environment,
      scope.workspaceId,
      hash,
    ],
    false,
    signal,
  );
  const [row] = rows;
  if (rows.length !== 1 || !row) throw new HeimdallError("unavailable");
  return decodeMembershipGeneration(row);
}

function decodeMembershipGeneration(row: GenerationRow): number {
  const { ready, lifecycle, mutation_blocked: blocked, generation, active, denied } = row;
  if (
    ready !== true ||
    typeof denied !== "boolean" ||
    (lifecycle === null ? blocked !== null || generation !== null : blocked !== false) ||
    (generation === null ? active !== null : typeof active !== "boolean")
  )
    throw new HeimdallError("unavailable");
  if (lifecycle === null || ["pending", "suspended", "tombstoned"].includes(lifecycle)) return 0;
  if (lifecycle !== "active") throw new HeimdallError("unavailable");
  if (generation === null) return 0;
  const value = typeof generation === "string" ? Number(generation) : NaN;
  if (!Number.isSafeInteger(value) || value < 1 || String(value) !== generation)
    throw new HeimdallError("unavailable");
  return active && !denied ? value : 0;
}
