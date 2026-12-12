import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { readSetupStatus } from "@techsavvyash/heimdall-sdk/provisioning";
import {
  activateFoundation,
  checkFoundation,
  grantMembershipGenerations,
  grantSetupJournal,
  installBaseline,
  installSetupJournal,
  stageFoundation,
  withMigrations,
} from "../../../deploy/local/database.mjs";

const app = { database: "heimdall_documents_demo", role: "heimdall_documents_runtime" };
const setup = { database: "heimdall_documents_setup", role: "heimdall_documents_operator" };
const stateFile = ".env.documents-database.json";
const stateError = () =>
  new Error("Documents database state is invalid or does not match this deployment");
const lockKey = "hashtext('heimdall.documents.demo'),hashtext('database-bootstrap-v1')";

function connection(database, user, password) {
  const url = new URL("postgresql://127.0.0.1:55432/postgres?sslmode=disable");
  url.pathname = "/" + database;
  url.username = user;
  url.password = password;
  return url.href;
}

async function usingPool(databaseUrl, run) {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 4,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
  });
  pool.on("error", () => {});
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

async function privateState(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const folder = await lstat(dir);
  if (!folder.isDirectory() || folder.uid !== process.getuid() || (folder.mode & 0o777) !== 0o700)
    throw new Error(
      "Documents database state requires a private directory owned by the current user",
    );
  const path = join(dir, stateFile);
  return {
    async read() {
      let file;
      try {
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw stateError();
      }
      try {
        const stats = await file.stat();
        if (
          !stats.isFile() ||
          stats.nlink !== 1 ||
          stats.uid !== process.getuid() ||
          (stats.mode & 0o777) !== 0o600 ||
          stats.size > 32_768
        )
          throw stateError();
        const value = JSON.parse(await file.readFile("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) throw stateError();
        return value;
      } catch {
        throw stateError();
      } finally {
        await file.close();
      }
    },
    async write(state) {
      const temporary = join(dir, stateFile + "." + randomUUID() + ".tmp");
      const file = await open(temporary, "wx", 0o600);
      try {
        try {
          await file.writeFile(JSON.stringify(state) + "\n", "utf8");
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, path);
        const parent = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}

function validateState(state, cluster) {
  const token = (value) => typeof value === "string" && /^[a-f0-9]{64}(?![\s\S])/.test(value);
  if (
    state.version !== 1 ||
    state.cluster !== cluster ||
    !token(state.writerPassword) ||
    !token(state.setupPassword) ||
    state.writerPassword === state.setupPassword
  )
    throw stateError();
  if (state.phase === "installing")
    throw new Error(
      "An earlier Documents database installation is unconfirmed. Inspect the local deployment before retrying.",
    );
  if (
    state.phase !== "ready" ||
    !state.receipt ||
    !token(state.receipt.appAccess) ||
    !token(state.receipt.setupAccess)
  )
    throw stateError();
}

async function catalog(admin) {
  const roleNames = [app.role, setup.role];
  const databaseNames = [app.database, setup.database];
  const roles = (
    await admin.query(
      `SELECT r.oid::text AS id,r.rolname AS name,
        r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolinherit
          OR r.rolreplication OR r.rolbypassrls) AND r.rolvaliduntil IS NULL
          AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
          AND NOT EXISTS (SELECT 1 FROM pg_db_role_setting s WHERE s.setrole=r.oid) AS restricted
     FROM pg_roles r WHERE r.rolname=ANY($1::text[]) ORDER BY r.rolname`,
      [roleNames],
    )
  ).rows;
  const databases = (
    await admin.query(
      `SELECT d.oid::text AS id,d.datname AS name,
       pg_get_userbyid(d.datdba)='postgres' AND d.datallowconn AND NOT d.datistemplate AS isolated,
       COALESCE((SELECT json_agg(json_build_array(a.grantee::text,a.privilege_type,a.is_grantable)
         ORDER BY a.grantee,a.privilege_type)
         FROM aclexplode(COALESCE(d.datacl,acldefault('d',d.datdba))) a WHERE a.grantee<>d.datdba),'[]') AS grants
     FROM pg_database d WHERE d.datname=ANY($1::text[]) ORDER BY d.datname`,
      [databaseNames],
    )
  ).rows;
  return { roles, databases };
}

function verifyCatalog({ roles, databases }) {
  for (const { role, database } of [app, setup]) {
    const account = roles.find(({ name }) => name === role);
    const target = databases.find(({ name }) => name === database);
    if (
      !account?.restricted ||
      !target?.isolated ||
      !isDeepStrictEqual(target.grants, [[account.id, "CONNECT", false]])
    )
      throw new Error("Documents database roles or connection grants have drifted");
  }
}

async function scopedAccess(pool) {
  const { rows } = await pool.query(`
    WITH namespaces AS (
      SELECT oid,nspname,nspowner,nspacl FROM pg_namespace
      WHERE nspname NOT IN ('information_schema','pg_catalog') AND left(nspname,3) <> 'pg_'
    )
    SELECT array['schema',n.nspname,n.nspowner::text,coalesce(n.nspacl::text,'')] AS entry
      FROM namespaces n
    UNION ALL SELECT array['relation',n.nspname,c.relname,c.relkind::text,c.relowner::text,coalesce(c.relacl::text,'')]
      FROM pg_class c JOIN namespaces n ON c.relnamespace=n.oid
    UNION ALL SELECT array['column',n.nspname,c.relname,a.attname,a.atttypid::text,a.attnotnull::text,coalesce(a.attacl::text,'')]
      FROM pg_attribute a JOIN pg_class c ON a.attrelid=c.oid JOIN namespaces n ON c.relnamespace=n.oid
      WHERE a.attnum>0 AND NOT a.attisdropped
    UNION ALL SELECT array['function',n.nspname,p.proname,p.proargtypes::text,p.proowner::text,p.prosecdef::text,coalesce(p.proacl::text,'')]
      FROM pg_proc p JOIN namespaces n ON p.pronamespace=n.oid
    UNION ALL SELECT array['default',a.defaclrole::text,a.defaclnamespace::text,a.defaclobjtype::text,a.defaclacl::text]
      FROM pg_default_acl a
    ORDER BY entry
  `);
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

async function createScope(admin, { database, role }, password) {
  // Role and database identifiers are constants. The password is generated as hexadecimal.
  await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT PASSWORD '${password}'`).catch(() => {
    throw new Error("Documents database role creation could not be confirmed");
  });
  await admin.query(`CREATE DATABASE ${database} OWNER postgres TEMPLATE template0`);
  await admin.query(
    `REVOKE ALL ON DATABASE ${database} FROM PUBLIC; GRANT CONNECT ON DATABASE ${database} TO ${role};`,
  );
}

async function verifyFreshDatabase(pool) {
  const { rows } = await pool.query(`
    SELECT NOT EXISTS (
      SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public','information_schema','pg_catalog')
      AND left(nspname,3) <> 'pg_'
    ) AND NOT EXISTS (
      SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace
    ) AS empty
  `);
  if (!rows[0]?.empty)
    throw new Error("Documents migrations require a newly created empty database");
  await pool.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
}

async function initialize(migrate, admin, state, appAdmin, setupAdmin, signal) {
  for (const [target, key] of [
    [app, "writerPassword"],
    [setup, "setupPassword"],
  ]) {
    signal.throwIfAborted();
    await createScope(admin, target, state[key]);
  }
  await usingPool(setupAdmin, async (pool) => {
    await verifyFreshDatabase(pool);
    await installSetupJournal(migrate, setupAdmin);
    await grantSetupJournal(pool, setup.role);
  });
  await usingPool(appAdmin, async (pool) => {
    await verifyFreshDatabase(pool);
    await installBaseline(migrate, appAdmin);
    await stageFoundation(pool, app.role);
    await activateFoundation(pool, app.role);
    await installBaseline(migrate, appAdmin, { generations: true });
    await grantMembershipGenerations(pool, app.role);
  });
}

/** Prepare an isolated Documents development database and hold its operator lock through the callback. */
export async function withDemoDatabase({ password, stateDir, signal }, run) {
  if (
    typeof password !== "string" ||
    !password ||
    typeof stateDir !== "string" ||
    !stateDir.trim() ||
    !(signal instanceof AbortSignal) ||
    typeof run !== "function"
  )
    throw new Error(
      "Documents database bootstrap requires the local admin password, private state and callback",
    );
  signal.throwIfAborted();
  const adminUrl = connection("postgres", "postgres", password);
  const appAdmin = connection(app.database, "postgres", password);
  const setupAdmin = connection(setup.database, "postgres", password);
  return usingPool(adminUrl, async (adminPool) => {
    const admin = await adminPool.connect();
    admin.on("error", () => {});
    try {
      const {
        rows: [locked],
      } = await admin.query(`
        SELECT pg_try_advisory_lock(${lockKey}) AS held,system_identifier::text AS cluster,
          NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off' AS writable
        FROM pg_control_system()
      `);
      if (!locked?.held || !locked.writable || !locked.cluster)
        throw new Error(
          "The local Documents database writer is unavailable or another seed holds its lock",
        );
      signal.throwIfAborted();
      const disk = await privateState(stateDir);
      let state = await disk.read();
      if (state) {
        validateState(state, locked.cluster);
      } else {
        const previous = await catalog(admin);
        if (previous.roles.length || previous.databases.length)
          throw new Error(
            "Documents database names are already in use without a matching local receipt",
          );
        state = {
          version: 1,
          phase: "installing",
          cluster: locked.cluster,
          writerPassword: randomBytes(32).toString("hex"),
          setupPassword: randomBytes(32).toString("hex"),
        };
        await withMigrations(
          async (migrate) => {
            signal.throwIfAborted();
            await admin.query("SELECT 1");
            await disk.write(state);
            await initialize(migrate, admin, state, appAdmin, setupAdmin, signal);
          },
          { signal },
        );
      }
      const objects = await catalog(admin);
      verifyCatalog(objects);
      const receipt = {
        ...objects,
        appAccess: await usingPool(appAdmin, scopedAccess),
        setupAccess: await usingPool(setupAdmin, scopedAccess),
      };
      if (state.phase === "ready" && !isDeepStrictEqual(state.receipt, receipt))
        throw new Error(
          "Documents database identity or privileges have changed since installation",
        );
      const databaseUrl = connection(app.database, app.role, state.writerPassword);
      const setupUrl = connection(setup.database, setup.role, state.setupPassword);
      await usingPool(databaseUrl, (pool) => checkFoundation(pool, true));
      return await usingPool(setupUrl, async (setupPool) => {
        await readSetupStatus(setupPool, "documents", "demo", signal);
        if (state.phase === "installing") await disk.write({ ...state, phase: "ready", receipt });
        signal.throwIfAborted();
        await admin.query("SELECT 1");
        const result = await run({ setupPool, databaseUrl });
        await admin.query("SELECT 1");
        signal.throwIfAborted();
        return result;
      });
    } finally {
      // Closing the original admin session releases the bootstrap advisory lock.
      admin.release(true);
    }
  });
}
