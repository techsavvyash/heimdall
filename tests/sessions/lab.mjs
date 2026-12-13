import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { prepareDatabase } from "../identity/database.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { Pool } = createRequire(new URL("../../sdk/typescript/package.json", import.meta.url))("pg");
const fixture = resolve(root, "contracts/fixtures/sessions/runtime-v1.json");

function docker(args, env) {
  return execFileSync("docker", args, {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 60000,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

export async function withSessionDatabase(run) {
  const password = randomBytes(24).toString("hex");
  const process = docker(
    [
      "run",
      "--detach",
      "--rm",
      "--tmpfs",
      "/var/lib/postgresql:rw,size=256m",
      "-p",
      "127.0.0.1::5432",
      "-e",
      "POSTGRES_PASSWORD",
      "-e",
      "PGDATA=/var/lib/postgresql/session-lab",
      "postgres:18.6-bookworm",
    ],
    { POSTGRES_PASSWORD: password },
  );
  let admin;
  let database;
  try {
    const address = docker(["port", process, "5432/tcp"]);
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    const adminURL = `postgresql://postgres:${password}@${address}/postgres?sslmode=disable`;
    admin = new Pool({ connectionString: adminURL, connectionTimeoutMillis: 1500 });
    admin.on("error", () => {});
    for (let n = 0; n < 100; n++) {
      if (
        await admin.query("SELECT 1").then(
          () => true,
          () => false,
        )
      )
        break;
      if (n === 99) throw new Error("PostgreSQL session lab did not start");
      await delay(100);
    }
    database = await prepareDatabase(adminURL, {
      productId: "editor",
      environment: "sessions",
      storeId: "store",
      modelId: "model",
      modelHash: "0".repeat(64),
      manifestVersion: 1,
    });
    await admin.end();
    admin = new Pool({ connectionString: database.adminURL });
    const testRole = new URL(database.writerURL).username;
    assert.match(testRole, /^heimdall_identity_[a-f0-9]{24}_writer$/);
    for (const revision of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      const path = `contracts/persistence/directory/000${revision}.sql`;
      await admin.query(await readFile(resolve(root, path), "utf8"));
    }
    await admin.query(`
      GRANT USAGE ON SCHEMA heimdall_directory TO ${testRole};
      GRANT USAGE ON SEQUENCE heimdall_directory.cleanup_revision TO ${testRole};
      GRANT SELECT, INSERT, UPDATE ON heimdall_directory.deactivations TO ${testRole};
      GRANT SELECT ON heimdall_directory.enrollments TO ${testRole};
      GRANT DELETE ON heimdall.identity_denials TO ${testRole};
    `);
    async function setAvailable(allow) {
      await admin.query(`${allow ? "GRANT" : "REVOKE"} EXECUTE ON FUNCTION
        heimdall_bindings.apply_session(jsonb) ${allow ? "TO" : "FROM"} ${testRole}`);
    }
    return await run({
      admin,
      dbURL: database.writerURL,
      activate: database.activate,
      activateAuthority: database.activateAuthority,
      activatePolicies: database.activatePolicies,
      adminURL: database.adminURL,
      setAvailable,
    });
  } finally {
    try {
      await admin?.end();
      await database?.close();
    } finally {
      docker(["rm", "-f", "-v", process]);
    }
  }
}

async function withBinaries(run) {
  const temporary = await mkdtemp(join(tmpdir(), "heimdall-session-runtime-"));
  try {
    const ts = join(temporary, "sessions-worker.mjs");
    const go = join(temporary, "sessions-worker-go");
    await symlink(
      resolve(root, "sdk/typescript/node_modules"),
      join(temporary, "node_modules"),
      "dir",
    );
    execFileSync(
      "pnpm",
      [
        "--filter",
        "@techsavvyash/heimdall-sdk",
        "exec",
        "rolldown",
        "test/fixtures/sessions-v06-worker.ts",
        "--platform",
        "node",
        "--format",
        "esm",
        "--external",
        "pg",
        "--file",
        ts,
      ],
      { cwd: root, stdio: "ignore", timeout: 120000 },
    );
    execFileSync("go", ["build", "-trimpath", "-o", go, "./internal/sessionsv06/testdata/worker"], {
      cwd: resolve(root, "sdk/go"),
      stdio: "ignore",
      timeout: 120000,
    });
    return await run({ ts: [globalThis.process.execPath, [ts]], go: [go, []] });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function withLab(run) {
  return withBinaries((commands) =>
    withSessionDatabase((database) => run({ ...database, commands })),
  );
}

export function worker(command, dbURL, address) {
  const child = spawn(command[0], command[1], {
    env: {
      ...process.env,
      HEIMDALL_SESSION_TEST_DB: dbURL,
      HEIMDALL_SESSION_TEST_FIXTURE: fixture,
      HEIMDALL_SESSION_TEST_ISSUER: address,
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const queues = lines[Symbol.asyncIterator]();
  const exited = once(child, "exit");
  return {
    pid: child.pid,
    async call(message) {
      child.stdin.write(JSON.stringify(message) + "\n");
      const next = await queues.next();
      if (next.done) throw new Error("Session worker exited early");
      return JSON.parse(next.value);
    },
    async stop() {
      child.stdin.end();
      const [code] = await exited;
      assert.equal(code, 0, "Session worker failed");
    },
  };
}
