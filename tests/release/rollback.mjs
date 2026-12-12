import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { withDatabase } from "../bindings/lab.mjs";

// All identifiers below come from the disposable identity lab. The old
// deployment uses its own login, which can be fenced independently.
function scope(lab) {
  const url = new URL(lab.db.writerURL);
  const database = url.pathname.slice(1);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(database, /^heimdall_identity_[0-9a-f]{24}$/);
  assert.equal(url.username, database + "_writer");
  return { url, database, writer: url.username, legacy: database + "_previous" };
}

async function drained(sql, role) {
  const { rows } = await sql.query(
    "SELECT rolcanlogin, (SELECT count(*)::int FROM pg_stat_activity WHERE usename=$1) AS connections FROM pg_roles WHERE rolname=$1",
    [role],
  );
  assert.deepEqual(
    rows,
    [{ rolcanlogin: false, connections: 0 }],
    "Retired login can still serve requests",
  );
}

export async function withPreviousRole(lab, run) {
  const { url, writer, legacy } = scope(lab);
  url.username = legacy;
  url.password = randomBytes(24).toString("hex");
  await lab.sql
    .query(
      "CREATE ROLE " + legacy + " LOGIN INHERIT PASSWORD '" + url.password + "' IN ROLE " + writer,
    )
    .catch(() => {
      throw new Error("Failed to create isolated previous deployment role");
    });
  try {
    await run(url.href, async () => {
      await lab.sql.query(
        "ALTER ROLE " + legacy + " NOLOGIN; REVOKE " + writer + " FROM " + legacy,
      );
      await drained(lab.sql, legacy);
      await assert.rejects(
        withDatabase(url.href, (pool) => pool.query("SELECT 1")),
        { code: "28000" },
      );
    });
  } finally {
    await lab.sql.query("DROP ROLE " + legacy);
  }
}

function backupTool(lab, database, input) {
  const container = lab.stack.databaseContainer;
  assert.match(container, /^[a-f0-9]{64}$/);
  const command = input
    ? ["pg_restore", "--exit-on-error", "--single-transaction"]
    : ["pg_dump", "--format=custom"];
  try {
    return execFileSync(
      "docker",
      ["exec", "-i", "--user", "postgres", container, ...command, "--dbname=" + database],
      {
        input,
        stdio: "pipe",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60000,
      },
    );
  } catch {
    throw new Error("Disposable database " + command[0] + " failed");
  }
}

// Never roll back to a pre-cutoff copy. Quiesce both generations, restore
// the current snapshot into a separate database and keep the source closed.
// The external issuer and graph are held unchanged across this rehearsal.
export async function restoreCompatible(lab, run) {
  const { database, writer, legacy, url } = scope(lab);
  const dest = database + "_restore";
  await lab.sql.query(
    "ALTER ROLE " + writer + " NOLOGIN; REVOKE CONNECT ON DATABASE " + database + " FROM " + writer,
  );
  await drained(lab.sql, legacy);
  await drained(lab.sql, writer);
  const snapshot = backupTool(lab, database);
  assert.equal(snapshot.toString("ascii", 0, 5), "PGDMP");
  await lab.sql.query("CREATE DATABASE " + dest + " TEMPLATE template0");
  try {
    await lab.sql.query("REVOKE ALL ON DATABASE " + dest + " FROM PUBLIC");
    backupTool(lab, dest, snapshot);
    const admin = new URL(lab.db.adminURL);
    admin.pathname = "/" + dest;
    await withDatabase(admin.href, async (sql) => {
      const { rows } = await sql.query(
        "SELECT state,database_version FROM heimdall.schema_metadata WHERE singleton",
      );
      assert.deepEqual(rows, [{ state: "ready", database_version: 6 }]);
      await drained(sql, legacy);
      await drained(sql, writer);
      await sql.query(
        "GRANT CONNECT ON DATABASE " + dest + " TO " + writer + "; ALTER ROLE " + writer + " LOGIN",
      );
      url.pathname = admin.pathname;
      await assert.rejects(
        withDatabase(lab.db.writerURL, (p) => p.query("SELECT 1")),
        { code: "42501" },
      );
      await run({ ...lab, sql, open: (language) => lab.openWorker(language, url.href) }, url.href);
    });
  } finally {
    snapshot.fill(0);
    await lab.sql.query("DROP DATABASE " + dest + " WITH (FORCE)");
  }
}
