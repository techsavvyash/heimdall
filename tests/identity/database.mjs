import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withDatabase } from "../bindings/lab.mjs";
import {
  activateFoundation,
  checkFoundation,
  grantMembershipGenerations,
  installBaseline,
  inTransaction,
  stageFoundation,
  withMigrations,
} from "../../deploy/local/database.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const persistence = join(root, "contracts/persistence");

function installLabBaseline(databaseURL, options) {
  return withMigrations((migrate) => installBaseline(migrate, databaseURL, options), {
    binary: process.env.HEIMDALL_TEST_IDENTITY_MIGRATE,
  });
}

function transact(databaseURL, run) {
  return withDatabase(databaseURL, (pool) => inTransaction(pool, run));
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

// Local qualification only. The test scope is created through real SDK operations.
// The scoped writer uses the runtime grants and cannot advance either migration ledger.
export async function prepareDatabase(databaseURL, scope, { auditBudget } = {}) {
  validateScope(scope);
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
    await installLabBaseline(adminURL, { auditBudget });
    await withDatabase(adminURL, (pool) => stageFoundation(pool, writer));
    await withDatabase(writerURL, (pool) => checkFoundation(pool, false));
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
      await withDatabase(adminURL, (pool) => activateFoundation(pool, writer));
      activated = true;
    },
    async activatePolicies() {
      assert(activated, "A bound session database is required");
      await installLabBaseline(adminURL, { generations: true, extensions: true });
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
      await installLabBaseline(adminURL, { generations: true });
      await installLabBaseline(adminURL, { generations: true }); // Retrying an interrupted deployment is safe.
      const ddl = await Promise.all(
        ["agents/0001.sql", "delegation/0001.sql"].map((file) =>
          readFile(join(persistence, file), "utf8"),
        ),
      );
      await transact(adminURL, async (client) => {
        for (const source of ddl) await client.query(source);
        await grantMembershipGenerations(client, writer);
        await client.query(`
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
