import { v06FoundationChecksum } from "./v06-readiness.js";
import type { Pool, PoolClient } from "pg";
import { HeimdallError } from "../errors.js";
import { query } from "./query.js";
// Legacy v1 policy; activated v2 uses the separate checker below.
export const sessionChecksum = "f71db3eece51c3230c27c89a4e154bda18e15de3276b2e7eb0001a3e38c79cc4";
// One statement observes metadata and ledger from the same PostgreSQL snapshot.
const sql = `SELECT NOT pg_is_in_recovery()
 AND current_setting('transaction_read_only') = 'off'
 AND (SELECT count(*) FROM heimdall.schema_metadata) = 1
 AND (SELECT count(*) FROM heimdall.schema_metadata WHERE singleton = true
   AND database_version = 1 AND state = 'ready'
   AND reader_min = 1 AND reader_max BETWEEN 1 AND 1000
   AND writer_min = 1 AND writer_max BETWEEN 1 AND 1000) = 1
 AND (SELECT count(*) FROM heimdall.migrations) = 1
 AND (SELECT count(*) FROM heimdall.migrations WHERE version = 1 AND checksum = $1) = 1 AS ready`;

// Read-only startup check; never infers initialization permission from missing tables.
export async function checkReadiness(pool: Pool, signal?: AbortSignal): Promise<void> {
  const rows = await query<{ ready: boolean }>(pool, sql, [sessionChecksum], false, signal);
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}

export const managedChecksum = "3df4dc62f6271691c56ac605c51012a97301b98c70454af62984cf253c066c55";
const managedOwnershipChecksum = "04e4119ec0cd01b2ffd07bf2d783dfaf3c6a2cd974fda287aa0cce4507ecc8e6";
const managedOwnershipSQL = `SELECT NOT pg_is_in_recovery()
 AND current_setting('transaction_read_only')='off'
 AND (SELECT count(*) FROM heimdall_managed.schema_metadata)=1
 AND EXISTS(SELECT 1 FROM heimdall_managed.schema_metadata WHERE singleton AND database_version=2 AND state='ready'
   AND reader_min=2 AND reader_max=2 AND writer_min=2 AND writer_max=2)
 AND (SELECT count(*) FROM heimdall_managed.migrations)=2
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=1 AND checksum=$1)
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=2 AND checksum='${managedOwnershipChecksum}') AS ready`;
const managedRetirementChecksum =
  "a16f75a1cd9fd8c4c759707123f4c9abc46fdb3ea487f54bbe9cf0df34a1eb46";
const managedRetirementSQL = `SELECT NOT pg_is_in_recovery()
 AND current_setting('transaction_read_only')='off'
 AND (SELECT count(*) FROM heimdall_managed.schema_metadata)=1
 AND EXISTS(SELECT 1 FROM heimdall_managed.schema_metadata WHERE singleton AND database_version=3 AND state='ready'
   AND reader_min=3 AND reader_max=3 AND writer_min=3 AND writer_max=3)
 AND (SELECT count(*) FROM heimdall_managed.migrations)=3
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=1 AND checksum=$1)
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=2 AND checksum='${managedOwnershipChecksum}')
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=3 AND checksum='${managedRetirementChecksum}') AS ready`;
const managedLegacySQL = sql.replaceAll("heimdall.", "heimdall_managed.");
const managedOnlySQL = `SELECT legacy.ready OR upgraded.ready OR retired.ready AS ready FROM (${managedLegacySQL}) legacy CROSS JOIN (${managedOwnershipSQL}) upgraded CROSS JOIN (${managedRetirementSQL}) retired`;
export const managedGenerationChecksum =
  "f6702587c27382c2dba1162d3428059fe68a0ffe23ad1e67d78c5c4f9b091d8a";
const managedGenerationSQL = `SELECT NOT pg_is_in_recovery()
 AND current_setting('transaction_read_only')='off'
 AND current_setting('session_replication_role') IN ('origin','local')
 AND EXISTS(SELECT 1 FROM heimdall_managed.schema_metadata WHERE singleton AND database_version=4 AND state='ready'
   AND reader_min=6 AND reader_max=6 AND writer_min=6 AND writer_max=6)
 AND (SELECT count(*) FROM heimdall_managed.migrations)=4
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=1 AND checksum=$1)
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=2 AND checksum='${managedOwnershipChecksum}')
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=3 AND checksum='${managedRetirementChecksum}')
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=4 AND checksum='${managedGenerationChecksum}')
 AND to_regclass('heimdall_managed.membership_generations') IS NOT NULL
 AND EXISTS(SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid=to_regclass('heimdall_managed.operations')
   AND tgname='membership_generation_writer' AND tgenabled IN ('O','A')
   AND tgfoid=to_regprocedure('heimdall_managed.apply_membership_generation()'))
 AND EXISTS(SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid=to_regclass('heimdall.identity_denials')
   AND tgname='membership_generation_denial' AND tgenabled IN ('O','A')
   AND tgfoid=to_regprocedure('heimdall_managed.apply_membership_identity_denial()')) AS ready`;
const managedSQL = `SELECT base.ready AND managed.ready AS ready FROM (${sql}) base CROSS JOIN (${managedOnlySQL.replaceAll("$1", "$2")}) managed`;
export async function checkManagedReadiness(pool: Pool, signal?: AbortSignal): Promise<void> {
  const rows = await query<{ ready: boolean }>(
    pool,
    managedSQL,
    [sessionChecksum, managedChecksum],
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}

// Activated decision-aware protocol. Kept separate from legacy v1 readers.
export const decisionChecksum = "f7e859c78a6d099ad4a4d35c96e553ba10a53e3ae7e23440237c769efcd50722";
const auditSQL = `SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'
 AND (SELECT count(*) FROM heimdall.schema_metadata)=1
 AND EXISTS(SELECT 1 FROM heimdall.schema_metadata WHERE singleton AND database_version=2 AND state='ready' AND reader_min=2 AND reader_max=2 AND writer_min=2 AND writer_max=2)
 AND (SELECT count(*) FROM heimdall.migrations)=2
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=1 AND checksum=$1)
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=2 AND checksum=$2)
 AND to_regclass('heimdall.audit_decisions') IS NOT NULL AS ready`;
export async function checkAuditReadiness(pool: Pool, signal?: AbortSignal): Promise<void> {
  const rows = await query<{ ready: boolean }>(
    pool,
    auditSQL,
    [sessionChecksum, decisionChecksum],
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}

const managedAuditSQL = `SELECT base.ready AND managed.ready AS ready FROM (${auditSQL}) base CROSS JOIN (${managedOnlySQL.replaceAll("$1", "$3")}) managed`;
export async function checkManagedAuditReadiness(pool: Pool, signal?: AbortSignal): Promise<void> {
  const rows = await query<{ ready: boolean }>(
    pool,
    managedAuditSQL,
    [sessionChecksum, decisionChecksum, managedChecksum],
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}

export const keyUsageChecksum = "eb47f12e3a390f450d63fea50e8da47708e5e473c78bb14761b56cfdcc799bef";
export const keyUsageSQL = sql.replaceAll("heimdall.", "heimdall_keys.");
export async function checkKeyUsageReadiness(pool: Pool, signal?: AbortSignal): Promise<void> {
  const rows = await query<{ ready: boolean }>(
    pool,
    keyUsageSQL,
    [keyUsageChecksum],
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}

export const capacityChecksum = "15da3b2fa8a64b285516dc554a9c1cb7268fec5427046722ab9854cc0710e492";
export const capacityPreparationChecksum =
  "60366da3390b8255dcabc6d1308a4fdfe22f012ee2e7e93a4434afb19c40ab86";
export const capacitySQL = `SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'
 AND (SELECT count(*) FROM heimdall.schema_metadata)=1
 AND EXISTS(SELECT 1 FROM heimdall.schema_metadata WHERE singleton AND database_version=3 AND state='ready' AND reader_min=3 AND reader_max=3 AND writer_min=3 AND writer_max=3)
 AND (SELECT count(*) FROM heimdall.migrations)=3
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=1 AND checksum=$1)
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=2 AND checksum=$2)
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=3 AND checksum=$3)
 AND (SELECT count(*) FROM heimdall_capacity.policy)=1
 AND (SELECT count(*) FROM heimdall_capacity.upgrade)=1
 AND (SELECT count(*) FROM heimdall_capacity.backfill)=1
 AND EXISTS(SELECT 1 FROM heimdall_capacity.backfill WHERE singleton AND phase='complete' AND after_product IS NULL AND after_environment IS NULL AND after_id IS NULL)
 AND EXISTS(SELECT 1 FROM heimdall_capacity.policy p JOIN heimdall_capacity.upgrade u USING(singleton) WHERE p.singleton AND p.state='ready' AND u.capacity_checksum=$3 AND u.preparation_checksum=$4 AND p.event_limit=u.event_limit AND p.byte_limit=u.byte_limit AND p.delivery_limit=u.delivery_limit) AS ready`;
export async function checkCapacityReadiness(pool: Pool, signal?: AbortSignal): Promise<void> {
  const rows = await query<{ ready: boolean }>(
    pool,
    capacitySQL,
    [sessionChecksum, decisionChecksum, capacityChecksum, capacityPreparationChecksum],
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}
const managedCapacitySQL = `SELECT base.ready AND managed.ready AS ready FROM (${capacitySQL}) base CROSS JOIN (${managedOnlySQL.replaceAll("$1", "$5")}) managed`;
export async function checkManagedCapacityReadiness(
  pool: Pool,
  signal?: AbortSignal,
): Promise<void> {
  const rows = await query<{ ready: boolean }>(
    pool,
    managedCapacitySQL,
    [
      sessionChecksum,
      decisionChecksum,
      capacityChecksum,
      capacityPreparationChecksum,
      managedChecksum,
    ],
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}

export const retentionChecksums = [
  "28a4d5070ee8b1ba0c68639838201a13082207ce144fd0f921d48320660675f9",
  "ff4c2d36f1c120f601de7addf5df4877c38fe1a5e4eae6ea93e0a9b0caeb4c33",
  "f9286fb217de9c86ecc5e525174d48698499c93498a6c9a8696247384e8280cd",
  "0b9ae1f226e71a0d8661b2deea928c39959871e545f4dd3164d53bb9939b61c0",
  "bd1388b8758ffbba64b8bc823383737f920ea1cc187aae6fd4c806f1947a62ef",
  "ef8d91118660fe24e0f0ad10bca5cdd4c9d8f02796eecf5263c9603bd8f22ad2",
];
// Shared audit and managed-state operations may run on both sides of the
// cutover. Authentication always selects one exact reader protocol.
const legacyProtocol = `((EXISTS(SELECT 1 FROM heimdall.schema_metadata WHERE singleton AND database_version=4 AND state='ready' AND reader_min=4 AND reader_max=4 AND writer_min=4 AND writer_max=4)
 AND (SELECT count(*) FROM heimdall.migrations)=4)
 OR (EXISTS(SELECT 1 FROM heimdall.schema_metadata WHERE singleton AND database_version=5 AND state='ready' AND reader_min=5 AND reader_max=5 AND writer_min=5 AND writer_max=5)
 AND (SELECT count(*) FROM heimdall.migrations)=5
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=5 AND checksum='b6f5f89911249318a85da849686db43d99db10e8c80d87c60ca67cd1091bb072')
 AND to_regclass('heimdall_retention.hold_release_capacity') IS NOT NULL
 AND to_regclass('heimdall_retention.hold_release_reservations') IS NOT NULL))`;
const boundProtocol = `(EXISTS(SELECT 1 FROM heimdall.schema_metadata WHERE singleton AND database_version=6 AND state='ready' AND reader_min=6 AND reader_max=6 AND writer_min=6 AND writer_max=6)
 AND (SELECT count(*) FROM heimdall.migrations)=6
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=5 AND checksum='b6f5f89911249318a85da849686db43d99db10e8c80d87c60ca67cd1091bb072')
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=6 AND checksum='${v06FoundationChecksum}')
 AND to_regclass('heimdall_retention.hold_release_capacity') IS NOT NULL
 AND to_regclass('heimdall_retention.hold_release_reservations') IS NOT NULL
 AND to_regclass('heimdall_bindings.session_records') IS NOT NULL
 AND to_regprocedure('heimdall_sign_in.apply(jsonb)') IS NOT NULL)`;
export const legacyRetentionSQL = `SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'
 AND (SELECT count(*) FROM heimdall.schema_metadata)=1
 AND ${legacyProtocol}
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=1 AND checksum=$1)
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=2 AND checksum=$2)
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=3 AND checksum=$3)
 AND (SELECT count(*) FROM heimdall_capacity.policy)=1
 AND (SELECT count(*) FROM heimdall_capacity.upgrade)=1
 AND (SELECT count(*) FROM heimdall_capacity.backfill)=1
 AND EXISTS(SELECT 1 FROM heimdall_capacity.backfill WHERE singleton AND phase='complete' AND after_product IS NULL AND after_environment IS NULL AND after_id IS NULL)
 AND EXISTS(SELECT 1 FROM heimdall_capacity.policy p JOIN heimdall_capacity.upgrade u USING(singleton) WHERE p.singleton AND p.state='ready' AND u.capacity_checksum=$3 AND u.preparation_checksum=$4 AND p.event_limit=u.event_limit AND p.byte_limit=u.byte_limit AND p.delivery_limit=u.delivery_limit)
 AND (SELECT count(*) FROM heimdall_retention.capacity)=1
 AND (SELECT count(*) FROM heimdall_retention.upgrade)=1
 AND (SELECT count(*) FROM heimdall_retention.backfill)=1
 AND EXISTS(SELECT 1 FROM heimdall_retention.capacity c JOIN heimdall_retention.upgrade u USING(singleton)
 WHERE c.singleton AND c.row_limit=u.row_limit AND c.byte_limit=u.byte_limit AND u.checksums=$5::text[])
 AND EXISTS(SELECT 1 FROM heimdall.migrations WHERE version=4 AND checksum=$6)
 AND EXISTS(SELECT 1 FROM heimdall_retention.backfill WHERE singleton AND phase='complete' AND after_product IS NULL AND after_environment IS NULL AND after_id IS NULL) AS ready`;

export const retentionSQL = legacyRetentionSQL.replace(
  legacyProtocol,
  `(${legacyProtocol} OR ${boundProtocol})`,
);
export const boundRetentionSQL = legacyRetentionSQL.replace(
  legacyProtocol,
  `(${boundProtocol} AND heimdall_v06.ready('${v06FoundationChecksum}',6,6))`,
);
export const retentionArgs = [
  sessionChecksum,
  decisionChecksum,
  capacityChecksum,
  capacityPreparationChecksum,
  retentionChecksums,
  retentionChecksums[0],
];
export async function checkRetentionReadiness(pool: Pool, signal?: AbortSignal): Promise<void> {
  const rows = await query<{ ready: boolean }>(
    pool,
    legacyRetentionSQL,
    retentionArgs,
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}
const managedRuntimeGenerationReady = `generations.ready AND EXISTS(
 SELECT 1 FROM heimdall.schema_metadata WHERE singleton AND state='ready'
  AND database_version=6 AND reader_min=6 AND reader_max=6 AND writer_min=6 AND writer_max=6)`;
const managedRuntimeReadinessSources = `FROM (${managedOnlySQL.replaceAll("$1", "$7")}) legacy
 CROSS JOIN (${managedGenerationSQL.replaceAll("$1", "$7")}) generations
 CROSS JOIN (${retentionSQL}) base`;
const managedRetentionSQL = `SELECT base.ready AND (legacy.ready OR (${managedRuntimeGenerationReady})) AS ready ${managedRuntimeReadinessSources}`;
export const managedWriteReadinessSQL = `SELECT CASE
 WHEN base.ready AND (${managedRuntimeGenerationReady})
 THEN set_config('heimdall.managed_writer_protocol','6',true)='6'
 ELSE base.ready AND legacy.ready END AS ready ${managedRuntimeReadinessSources}`;
export const membershipGenerationReadinessSQL = `SELECT base.ready AND generations.ready AS ready
 FROM (${boundRetentionSQL}) base CROSS JOIN (${managedGenerationSQL.replaceAll("$1", "$7")}) generations`;
export async function checkManagedRetentionReadiness(
  pool: Pool,
  signal?: AbortSignal,
): Promise<void> {
  const rows = await query<{ ready: boolean }>(
    pool,
    managedRetentionSQL,
    [...retentionArgs, managedChecksum],
    false,
    signal,
  );
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}

export async function lockRetentionAdmission(client: PoolClient): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock_shared(74162401)");
  const rows = (await client.query<{ ready: boolean }>(retentionSQL, retentionArgs)).rows;
  if (rows.length !== 1 || rows[0]?.ready !== true) throw new HeimdallError("unavailable");
}

export function managedReadQuery(
  statement: string,
  args: unknown[],
  retained: boolean,
): [string, unknown[]] {
  if (!retained) return [statement, args];
  const readiness = managedRetentionSQL.replace(
    /\$[1-7]/g,
    (p) => "$" + (Number(p.slice(1)) + args.length),
  );
  return [
    statement.replaceAll(
      "NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'",
      "(" + readiness + ")",
    ),
    [...args, ...retentionArgs, managedChecksum],
  ];
}
