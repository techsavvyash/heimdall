import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const persistence = join(root, "contracts/persistence");
const foundationChecksum = "ef6d6f07c2541055a12cfe9231133a4d549035a776ef06dc5802878e17c55904";
const readiness = "SELECT heimdall_v06.ready($1, 6, 6) AS ready";

export async function withMigrations(run, { binary, signal } = {}) {
  const temporary = binary ? undefined : await mkdtemp(join(tmpdir(), "heimdall-local-migrate-"));
  try {
    const command = binary ?? join(temporary, "heimdall-migrate");
    if (!binary) {
      await execute(
        "go",
        ["build", "-mod=readonly", "-trimpath", "-o", command, "./cmd/heimdall-migrate"],
        { cwd: join(root, "sdk/go"), signal, timeout: 120_000 },
      ).catch(() => {
        signal?.throwIfAborted();
        throw new Error("Could not build the Heimdall migration command");
      });
    }
    return await run(async (databaseURL, args) => {
      await execute(command, args, {
        env: { ...process.env, HEIMDALL_MIGRATION_DATABASE_URL: databaseURL },
        signal,
        timeout: 45_000,
      }).catch(() => {
        signal?.throwIfAborted();
        throw new Error("Local database migration failed at " + args[0]);
      });
    });
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

export async function installBaseline(
  migrate,
  adminURL,
  { generations = false, extensions = false, auditBudget } = {},
) {
  const { events = 10000, deliveries = 32000, retainedRows = 18000 } = auditBudget ?? {};
  const session = join(persistence, "session");
  const managed = join(persistence, "managed");
  const drained = ["--writers-drained"];
  const directory = [...drained, "--sql-directory", session];
  const commands = generations
    ? [["--upgrade-managed-generations", ...drained, "--sql", join(managed, "0004.sql")]]
    : [
        ["--initialize-session-schema", "--sql", join(session, "0001.sql")],
        ["--initialize-managed-schema", "--sql", join(managed, "0001.sql")],
        ["--upgrade-managed-ownership", ...drained, "--sql", join(managed, "0002.sql")],
        ["--upgrade-managed-retirement", ...drained, "--sql", join(managed, "0003.sql")],
        ["--prepare-audit-upgrade", ...directory],
        ["--backfill-audit-upgrade", ...drained],
        ["--activate-audit-upgrade", ...drained],
        [
          "--prepare-capacity-upgrade",
          ...directory,
          "--capacity-events",
          String(events),
          "--capacity-bytes",
          // Every pending decision reserves two 1.5 MB records. Budget for
          // a full 256-action snapshot plus its parent and existing history.
          "1000000000",
          "--capacity-deliveries",
          String(deliveries),
        ],
        ["--backfill-capacity-upgrade", ...drained],
        ["--backfill-capacity-upgrade", ...drained],
        ["--activate-capacity-upgrade", ...drained],
        [
          "--prepare-retention-upgrade",
          ...directory,
          // The four pairings share an append-only decision and event history.
          "--retention-rows",
          String(retainedRows),
          "--retention-bytes",
          String(retainedRows * 8192),
        ],
        ["--backfill-retention-upgrade", ...drained],
        ["--backfill-retention-upgrade", ...drained],
        ["--activate-retention-upgrade", ...drained],
        ["--prepare-hold-release-upgrade", ...directory],
        ["--activate-hold-release-upgrade", ...drained],
        ["--install-retirement-index", ...directory],
        ["--status", "managed-v5"],
      ];
  if (extensions)
    for (const feature of ["rolepolicy", "resources"]) {
      commands.push(
        [
          "--initialize-" + feature + "-schema",
          ...drained,
          "--sql",
          join(persistence, feature, "0001.sql"),
        ],
        ["--status", feature],
      );
    }
  for (const args of commands) await migrate(adminURL, args);
}

export async function installSetupJournal(migrate, adminURL) {
  await migrate(adminURL, [
    "--initialize-setup-schema",
    "--sql",
    join(persistence, "setup/0001.sql"),
  ]);
  await migrate(adminURL, ["--status", "setup"]);
}

export async function inTransaction(pool, run) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function roleName(role) {
  assert(typeof role === "string" && /^[a-z][a-z0-9_]{0,62}(?![\s\S])/.test(role));
  return role;
}

export async function grantSetupJournal(pool, operator) {
  const role = roleName(operator);
  await pool.query(`
    GRANT USAGE ON SCHEMA heimdall_setup TO ${role};
    GRANT SELECT ON heimdall_setup.schema_metadata, heimdall_setup.migrations,
      heimdall_setup.plans, heimdall_setup.steps TO ${role};
    GRANT EXECUTE ON FUNCTION heimdall_setup.claim(text,text,text,integer,integer,uuid),
      heimdall_setup.confirm(text,text,text,integer,uuid,text) TO ${role};
  `);
}

function baselineGrants(writer) {
  return `
    GRANT USAGE ON SCHEMA heimdall, heimdall_capacity, heimdall_retention, heimdall_managed,
      heimdall_v06 TO ${writer};
    GRANT SELECT ON heimdall.schema_metadata, heimdall.migrations, heimdall.records,
      heimdall.identity_denials, heimdall.audit_events, heimdall.audit_deliveries,
      heimdall.audit_decisions TO ${writer};
    GRANT DELETE ON heimdall.records TO ${writer};
    GRANT INSERT, UPDATE ON heimdall.identity_denials, heimdall.audit_decisions TO ${writer};
    GRANT INSERT ON heimdall.audit_events, heimdall.audit_deliveries TO ${writer};

    GRANT SELECT ON heimdall_capacity.policy, heimdall_capacity.upgrade, heimdall_capacity.backfill,
      heimdall_capacity.event_charges, heimdall_capacity.reservations TO ${writer};
    GRANT INSERT ON heimdall_capacity.event_charges TO ${writer};
    GRANT INSERT, UPDATE ON heimdall_capacity.reservations TO ${writer};
    GRANT UPDATE(used_events, used_bytes, used_deliveries, reserved_events, reserved_bytes,
      reserved_deliveries) ON heimdall_capacity.policy TO ${writer};
    GRANT SELECT ON heimdall_retention.capacity, heimdall_retention.upgrade,
      heimdall_retention.backfill, heimdall_retention.event_identities,
      heimdall_retention.decision_identities, heimdall_retention.hold_release_capacity,
      heimdall_retention.hold_release_reservations, heimdall_retention.retirements,
      heimdall_retention.event_holds TO ${writer};
    GRANT INSERT, UPDATE ON heimdall_retention.event_identities,
      heimdall_retention.decision_identities TO ${writer};
    GRANT UPDATE(used_rows, reserved_rows) ON heimdall_retention.capacity TO ${writer};

    GRANT SELECT ON heimdall_managed.schema_metadata, heimdall_managed.migrations,
      heimdall_managed.workspaces, heimdall_managed.operations,
      heimdall_managed.membership_candidates TO ${writer};
    GRANT INSERT, UPDATE ON heimdall_managed.workspaces, heimdall_managed.operations,
      heimdall_managed.membership_candidates TO ${writer};
    GRANT DELETE ON heimdall_managed.membership_candidates TO ${writer};
    GRANT USAGE ON SEQUENCE heimdall_managed.revision_seq,
      heimdall_managed.candidate_position_seq TO ${writer};

    GRANT SELECT ON heimdall_v06.schema_metadata, heimdall_v06.migrations TO ${writer};
    GRANT EXECUTE ON FUNCTION heimdall_v06.ready(text, integer, integer),
      heimdall_v06.source_history_matches() TO ${writer};
  `;
}

function identityGrants(writer) {
  return `
    GRANT USAGE ON SCHEMA heimdall_bindings, heimdall_sign_in TO ${writer};
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA heimdall_bindings TO ${writer};
    GRANT SELECT ON ALL TABLES IN SCHEMA heimdall_bindings TO ${writer};
    GRANT INSERT ON heimdall_bindings.barriers, heimdall_bindings.proofs,
      heimdall_bindings.receipts, heimdall_bindings.session_events, heimdall_bindings.flows TO ${writer};
    GRANT INSERT, UPDATE ON heimdall_bindings.epochs, heimdall_bindings.families,
      heimdall_bindings.slots, heimdall_bindings.session_records,
      heimdall_bindings.session_workspace_activity, heimdall_bindings.session_workspace_rules
      TO ${writer};
    GRANT UPDATE ON heimdall_bindings.barriers TO ${writer};
    GRANT INSERT, UPDATE ON heimdall_bindings.refresh_cleanup TO ${writer};
    GRANT INSERT, DELETE ON heimdall_bindings.refresh_successors TO ${writer};
    GRANT DELETE ON heimdall_bindings.flows, heimdall_bindings.session_records TO ${writer};
    GRANT EXECUTE ON FUNCTION heimdall_sign_in.apply(jsonb) TO ${writer};
  `;
}

export async function stageFoundation(pool, writer) {
  roleName(writer);
  const catalog = JSON.parse(await readFile(join(persistence, "v06/catalog.json"), "utf8"));
  assert.deepEqual(catalog, {
    formatVersion: 1,
    baseline: { release: "sdk/go/v0.5.0", databaseVersion: 5 },
    migrations: [{ version: 1, path: "0001.sql", checksum: foundationChecksum }],
  });
  const foundation = await readFile(join(persistence, "v06/0001.sql"));
  assert.equal(createHash("sha256").update(foundation).digest("hex"), foundationChecksum);

  await inTransaction(pool, async (client) => {
    await client.query(foundation.toString("utf8"));
    await client.query("INSERT INTO heimdall_v06.migrations VALUES (1, $1)", [foundationChecksum]);
    await client.query(baselineGrants(writer));
  });
}

export async function checkFoundation(pool, expected) {
  const { rows } = await pool.query(readiness, [foundationChecksum]);
  assert.equal(rows[0]?.ready, expected, "Unexpected local identity database readiness");
}

export async function activateFoundation(pool, writer) {
  roleName(writer);
  const artifacts = await Promise.all(
    ["bindings/0001.sql", "bindings/0002.sql", "bindings/0003.sql", "sign-in/0001.sql"].map(
      (artifact) => readFile(join(persistence, artifact), "utf8"),
    ),
  );
  // These markers are for a locally created database. Existing deployments
  // follow the coordinated drain and cutover in the persistence contract.
  await inTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(74162401)");
    for (const artifact of artifacts) await client.query(artifact);
    await client.query(identityGrants(writer));
    await client.query(
      `UPDATE heimdall.schema_metadata
       SET database_version=6, reader_min=6, reader_max=6, writer_min=6, writer_max=6
       WHERE singleton AND state='ready' AND database_version=5`,
    );
    await client.query("INSERT INTO heimdall.migrations(version, checksum) VALUES (6, $1)", [
      foundationChecksum,
    ]);
    await client.query("UPDATE heimdall_v06.schema_metadata SET state='ready' WHERE singleton");
    const { rows } = await client.query(readiness, [foundationChecksum]);
    assert.equal(rows[0]?.ready, true, "Identity lab could not publish the protocol marker");
  });
}

export async function grantMembershipGenerations(pool, writer) {
  await pool.query(
    `GRANT SELECT ON heimdall_managed.membership_generations TO ${roleName(writer)}`,
  );
}
