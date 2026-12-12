import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { withDatabase } from "../bindings/lab.mjs";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const persistence = join(root, "contracts/persistence");
const foundationChecksum = "ef6d6f07c2541055a12cfe9231133a4d549035a776ef06dc5802878e17c55904";
const readiness = "SELECT heimdall_v06.ready($1, 6, 6) AS ready";

async function installBaseline(adminURL, generations = false, extensions = false) {
  const temporary = await mkdtemp(join(tmpdir(), "heimdall-identity-migrate-"));
  try {
    // A process-mode image can package this same CLI and the shared SQL.
    const packaged = process.env.HEIMDALL_TEST_IDENTITY_MIGRATE;
    const binary = packaged ?? join(temporary, "heimdall-migrate");
    if (!packaged) {
      await execute(
        "go",
        ["build", "-mod=readonly", "-trimpath", "-o", binary, "./cmd/heimdall-migrate"],
        {
          cwd: join(root, "sdk/go"),
          timeout: 120_000,
        },
      ).catch(() => {
        throw new Error("Identity lab could not build the migration CLI");
      });
    }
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
            "10000",
            "--capacity-bytes",
            // Every pending decision reserves two 1.5 MB records. Budget for
            // a full 256-action snapshot plus its parent and existing history.
            "1000000000",
            "--capacity-deliveries",
            "32000",
          ],
          ["--backfill-capacity-upgrade", ...drained],
          ["--backfill-capacity-upgrade", ...drained],
          ["--activate-capacity-upgrade", ...drained],
          [
            "--prepare-retention-upgrade",
            ...directory,
            // The four pairings share an append-only decision and event history.
            "--retention-rows",
            "18000",
            "--retention-bytes",
            "147456000",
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
    for (const args of commands) {
      await execute(binary, args, {
        env: { ...process.env, HEIMDALL_MIGRATION_DATABASE_URL: adminURL },
        timeout: 45_000,
      }).catch(() => {
        throw new Error("Identity lab baseline migration failed at " + args[0]);
      });
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function transact(databaseURL, run) {
  return withDatabase(databaseURL, async (pool) => {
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
  });
}

function validateScope({ productId, environment, modelId, storeId, modelHash, manifestVersion }) {
  const scope = /^[A-Za-z0-9_-]{1,64}(?![\s\S])/;
  const graphId = /^[A-Za-z0-9_-]{1,128}(?![\s\S])/;
  assert(
    typeof productId === "string" &&
      scope.test(productId) &&
      typeof environment === "string" &&
      scope.test(environment) &&
      typeof modelId === "string" &&
      graphId.test(modelId) &&
      typeof storeId === "string" &&
      graphId.test(storeId) &&
      typeof modelHash === "string" &&
      /^[a-f0-9]{64}(?![\s\S])/.test(modelHash) &&
      Number.isInteger(manifestVersion) &&
      manifestVersion >= 1 &&
      manifestVersion <= 2147483647,
    "Identity lab requires a valid product, environment and model binding",
  );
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

// Local qualification only. The test scope is created through real SDK operations.
// The scoped writer uses the runtime grants and cannot advance either migration ledger.
export async function prepareDatabase(databaseURL, scope) {
  validateScope(scope);
  const catalog = JSON.parse(await readFile(join(persistence, "v06/catalog.json"), "utf8"));
  assert.deepEqual(catalog, {
    formatVersion: 1,
    baseline: { release: "sdk/go/v0.5.0", databaseVersion: 5 },
    migrations: [{ version: 1, path: "0001.sql", checksum: foundationChecksum }],
  });
  const foundation = await readFile(join(persistence, "v06/0001.sql"));
  assert.equal(createHash("sha256").update(foundation).digest("hex"), foundationChecksum);

  const name = "heimdall_identity_" + randomBytes(12).toString("hex");
  const writer = name + "_writer";
  const password = randomBytes(24).toString("hex");
  const admin = new URL(databaseURL);
  assert(admin.hostname === "127.0.0.1", "Identity lab requires a disposable loopback cluster");
  admin.pathname = "/" + name;
  const login = new URL(admin);
  login.username = writer;
  login.password = password;
  const adminURL = admin.href;
  const writerURL = login.href;

  let createdDatabase = false;
  let createdRole = false;
  const exporter = name + "_exporter";
  let createdExporter = false;
  let activated = false;
  async function close() {
    await withDatabase(databaseURL, async (pool) => {
      if (createdDatabase) {
        await pool.query(`DROP DATABASE ${name} WITH (FORCE)`);
        createdDatabase = false;
      }
      if (createdExporter) {
        await pool.query(`DROP ROLE ${exporter}`);
        createdExporter = false;
      }
      if (createdRole) {
        await pool.query(`DROP ROLE ${writer}`);
        createdRole = false;
      }
    });
  }

  try {
    await withDatabase(databaseURL, async (pool) => {
      await pool.query(`CREATE DATABASE ${name} TEMPLATE template0`);
      createdDatabase = true;
      await pool.query(`CREATE ROLE ${writer} LOGIN NOINHERIT PASSWORD '${password}'`).catch(() => {
        throw new Error("Identity lab could not create its writer role");
      });
      createdRole = true;
      await pool.query(`
        REVOKE ALL ON DATABASE ${name} FROM PUBLIC;
        GRANT CONNECT ON DATABASE ${name} TO ${writer};
      `);
    });
    await installBaseline(adminURL);
    await transact(adminURL, async (client) => {
      await client.query(foundation.toString("utf8"));
      await client.query("INSERT INTO heimdall_v06.migrations VALUES (1, $1)", [
        foundationChecksum,
      ]);
      await client.query(baselineGrants(writer));
    });
    await withDatabase(writerURL, async (pool) => {
      const { rows } = await pool.query(readiness, [foundationChecksum]);
      assert.equal(rows[0]?.ready, false, "Staged identity storage admitted a writer");
    });
  } catch (error) {
    await close();
    throw error;
  }

  return {
    adminURL,
    writerURL,
    async installExporter() {
      const url = new URL(adminURL);
      url.username = exporter;
      url.password = randomBytes(24).toString("hex");
      await transact(adminURL, async (client) => {
        await client
          .query(`CREATE ROLE ${exporter} LOGIN NOINHERIT PASSWORD '${url.password}'`)
          .catch(() => {
            throw new Error("Identity lab could not create its export role");
          });
        await client.query(`
          GRANT CONNECT ON DATABASE ${name} TO ${exporter};
          GRANT USAGE ON SCHEMA heimdall, heimdall_capacity, heimdall_retention, heimdall_bindings, heimdall_sign_in TO ${exporter};
          GRANT SELECT ON heimdall.schema_metadata, heimdall.migrations,
            heimdall.audit_events, heimdall.audit_deliveries,
            heimdall_capacity.policy, heimdall_capacity.upgrade, heimdall_capacity.backfill,
            heimdall_retention.capacity, heimdall_retention.upgrade, heimdall_retention.backfill,
            heimdall_retention.event_identities, heimdall_retention.hold_release_capacity,
            heimdall_retention.hold_release_reservations TO ${exporter};
          GRANT UPDATE (state, attempts, next_attempt_at, delivered_at)
            ON heimdall.audit_deliveries TO ${exporter};
        `);
      });
      createdExporter = true;
      return url.href;
    },
    async installProduct() {
      const product = scope.productId;
      assert(["ledger", "support"].includes(product));
      const ddl = await readFile(join(root, "examples", product, "schema.sql"), "utf8");
      await transact(adminURL, async (client) => {
        await client.query(ddl);
        if (product === "ledger")
          await client.query(`
        ALTER TABLE ledger.invoices ADD COLUMN version integer NOT NULL DEFAULT 1;
        CREATE TABLE ledger.jobs(workspace_id text NOT NULL,invoice_id text NOT NULL,operation_id text PRIMARY KEY);
        CREATE TABLE ledger.uses(workspace_id text NOT NULL,invoice_id text NOT NULL,receipt text PRIMARY KEY);
        GRANT UPDATE(version) ON ledger.invoices TO ${writer};
        GRANT INSERT ON ledger.jobs,ledger.uses TO ${writer};`);
        await client.query(`GRANT USAGE ON SCHEMA ${product} TO ${writer};
        GRANT SELECT ON ALL TABLES IN SCHEMA ${product} TO ${writer}`);
      });
    },
    async activate() {
      assert(createdDatabase && !activated, "Identity lab activation requires a staged database");
      const artifacts = await Promise.all(
        ["bindings/0001.sql", "bindings/0002.sql", "bindings/0003.sql", "sign-in/0001.sql"].map(
          (artifact) => readFile(join(persistence, artifact), "utf8"),
        ),
      );
      // Disposable cutover markers. Production deployment must independently
      // drain incompatible processes, retire admission and verify the affected scopes.
      await transact(adminURL, async (client) => {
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
      activated = true;
    },
    async activatePolicies() {
      assert(activated, "A bound session database is required");
      await installBaseline(adminURL, true, true);
      await transact(adminURL, async (client) => {
        await client.query(`
         GRANT USAGE ON SCHEMA heimdall_resources,heimdall_rolepolicy TO ${writer};
         GRANT SELECT ON ALL TABLES IN SCHEMA heimdall_resources,heimdall_rolepolicy TO ${writer};
         GRANT INSERT,UPDATE ON heimdall_resources.incarnations,heimdall_resources.operations,
           heimdall_rolepolicy.policies,heimdall_rolepolicy.operations TO ${writer};
         GRANT INSERT,UPDATE,DELETE ON heimdall_resources.assignments TO ${writer};
         GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA heimdall_resources TO ${writer};
        `);
      });
    },
    async activateAuthority() {
      assert(activated, "A bound session database is required");
      await installBaseline(adminURL, true);
      await installBaseline(adminURL, true); // Retrying an interrupted deployment is safe.
      const ddl = await Promise.all(
        ["agents/0001.sql", "delegation/0001.sql"].map((file) =>
          readFile(join(persistence, file), "utf8"),
        ),
      );
      await transact(adminURL, async (client) => {
        for (const source of ddl) await client.query(source);
        await client.query(`
          GRANT SELECT ON heimdall_managed.membership_generations TO ${writer};
          GRANT USAGE ON SCHEMA heimdall_delegation, heimdall_agents TO ${writer};
          GRANT SELECT ON ALL TABLES IN SCHEMA heimdall_delegation,heimdall_agents TO ${writer};
          GRANT INSERT ON heimdall_delegation.records,heimdall_delegation.operation_receipts TO ${writer};
          GRANT UPDATE ON heimdall_delegation.records TO ${writer};
          GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA heimdall_agents TO ${writer};
          GRANT INSERT ON ALL TABLES IN SCHEMA heimdall_agents TO ${writer};
          GRANT UPDATE ON heimdall_agents.agents,heimdall_agents.credentials,heimdall_agents.challenges TO ${writer};
          GRANT DELETE ON heimdall_agents.challenges TO ${writer};
        `);
      });
    },
    close,
  };
}
