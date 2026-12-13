import type { Pool, PoolClient } from "pg";
import { HeimdallError } from "../errors.js";
import { encodeIdentity } from "../identity-encoding.js";
import type { Intent } from "../operations.js";
import { identityHash, identityLock } from "./identity.js";
import { query } from "./query.js";

type Approval = Readonly<{
  productId: string;
  environment: string;
  issuer: string;
  organizationId: string;
  subject: string;
  workspaceId: string;
  ruleId: string;
  revision: string;
  actorKey: string;
  kind: "add_member" | "assign_roles";
  roles: readonly string[];
  key: string;
  plan: string;
}>;

// Even an initial (revision zero) grant must remember the last deactivation
// revision. Releasing a denial does not restore the earlier generation.
const generationSQL = `SELECT (CASE
  WHEN $7::bigint=0 AND n.identity_hash IS NULL AND (d.identity_hash IS NULL OR
    (d.issuer=$3 AND d.organization_id=$4 AND d.subject=$5)) THEN COALESCE(d.revision,0)
  WHEN d.revision=$7::bigint AND d.issuer=$3 AND d.organization_id=$4 AND d.subject=$5
    AND d.completed AND NOT d.reactivation_released AND n.reason='inactive'
    AND n.observed_at<d.reactivation_started_at THEN d.revision
END)::text AS generation
FROM (SELECT 1) seed
LEFT JOIN heimdall_directory.deactivations d ON d.product_id=$1 AND d.environment=$2 AND d.identity_hash=$6
LEFT JOIN heimdall.identity_denials n ON n.product_id=$1 AND n.environment=$2 AND n.identity_hash=$6`;

function scope(a: Approval) {
  return [
    a.productId,
    a.environment,
    a.issuer,
    a.organizationId,
    a.subject,
    identityHash(a.issuer, a.subject),
    a.revision,
  ] as const;
}

export class DirectoryEnrollmentCall {
  private constructor(
    readonly signal: AbortSignal,
    private readonly approval: Approval,
    private readonly generation: string | null,
  ) {
    Object.freeze(this);
  }

  static async capture(pool: Pool, approval: Approval, signal: AbortSignal) {
    const a = Object.freeze({ ...approval, roles: Object.freeze([...approval.roles]) });
    const rows = await query<{ generation: string | null }>(
      pool,
      `${generationSQL} WHERE NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'`,
      [...scope(a)],
      false,
      signal,
    );
    if (rows.length !== 1) throw new HeimdallError("unavailable");
    return new DirectoryEnrollmentCall(signal, a, rows[0]!.generation);
  }

  private async lockAndCheck(client: PoolClient) {
    const args = scope(this.approval);
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [
      identityLock(args[0], args[1], args[5]),
    ]);
    const { rows } = await client.query<{ generation: string | null }>(generationSQL, [...args]);
    if (this.generation === null || rows[0]?.generation !== this.generation)
      throw new HeimdallError("conflict");
  }

  async record(client: PoolClient) {
    await this.lockAndCheck(client);
    const {
      productId,
      environment,
      issuer,
      organizationId,
      subject,
      workspaceId,
      ruleId,
      plan,
      revision,
    } = this.approval;
    const result = await client.query(
      `INSERT INTO heimdall_directory.enrollments(product_id,environment,issuer,organization_id,subject,workspace_id,rule_id,plan,reactivation_revision)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::bigint)
      ON CONFLICT(product_id,environment,issuer,organization_id,subject,workspace_id,rule_id,reactivation_revision)
      DO UPDATE SET plan=EXCLUDED.plan WHERE enrollments.plan=EXCLUDED.plan`,
      [
        productId,
        environment,
        issuer,
        organizationId,
        subject,
        workspaceId,
        ruleId,
        plan,
        revision,
      ],
    );
    if (result.rowCount !== 1) throw new HeimdallError("conflict");
  }

  async admit(client: PoolClient, intent: Intent, key: string) {
    const a = this.approval;
    if (
      intent.productId !== a.productId ||
      intent.environment !== a.environment ||
      intent.target.issuer !== a.issuer ||
      intent.target.subject !== a.subject ||
      intent.workspaceId !== a.workspaceId ||
      intent.kind !== a.kind ||
      key !== a.key ||
      encodeIdentity(intent.actor.issuer, intent.actor.subject) !== a.actorKey ||
      intent.roles.length !== a.roles.length ||
      [...intent.roles].sort().some((role, index) => role !== a.roles[index])
    )
      throw new HeimdallError("conflict");
    // The journal and the scope reservation commit before we let a newer deny
    // take the same subject lock. No provider or graph I/O runs under it.
    await this.lockAndCheck(client);
    const { rows } = await client.query<{ approved: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM heimdall_directory.enrollments
       WHERE product_id=$1 AND environment=$2 AND issuer=$3 AND organization_id=$4
         AND subject=$5 AND workspace_id=$6 AND rule_id=$7 AND plan=$8::jsonb
         AND reactivation_revision=$9::bigint) AS approved`,
      [
        a.productId,
        a.environment,
        a.issuer,
        a.organizationId,
        a.subject,
        a.workspaceId,
        a.ruleId,
        a.plan,
        a.revision,
      ],
    );
    if (rows[0]?.approved !== true) throw new HeimdallError("conflict");
  }
}
