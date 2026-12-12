import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { enterpriseProcessAddress, isolatedEnterpriseNetwork } from "./enterprise-network.mjs";
import {
  getLoopbackPort,
  issuerCredentials,
  issuerEnvironment,
  password,
  waitFor,
} from "./lifecycle.mjs";

const loopback = "127.0.0.1";
const postgresUser = "postgres";
const probeDatabase = "heimdall_probe";
const toolEnvironment = { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", TZ: "UTC" };

function start(command, args, { env = toolEnvironment, input, signal } = {}) {
  const child = spawn(command, args, {
    env,
    signal,
    stdio: [input === undefined ? "ignore" : "pipe", "ignore", "ignore"],
  });
  child.on("error", () => {});
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);
  const closed = new Promise((resolve) => child.once("close", resolve));
  return { child, closed };
}

async function command(program, args, options) {
  const { closed } = start(program, args, options);
  return (await closed) === 0;
}

async function stop(service, signal) {
  if (!service) return;
  const { child, closed } = service;
  child.kill(signal);
  const exited = closed.then(() => true);
  if (await Promise.race([exited, delay(5_000, false, { ref: false })])) return;
  child.kill("SIGKILL");
  assert(
    await Promise.race([exited, delay(5_000, false, { ref: false })]),
    "Issuer lab: child process leaked",
  );
}

async function runCallback(callback, stack, signal) {
  signal.throwIfAborted();
  let abort;
  const canceled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([callback(stack), canceled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// Single-container fixture. Endpoints and credentials are generated for each invocation.
export async function withProcessIssuer(
  callback,
  {
    signal,
    enterpriseDirectory = false,
    enterpriseCertificate,
    databaseAdmin: needsAdmin = false,
  } = {},
) {
  assert(
    !enterpriseCertificate || enterpriseDirectory,
    "Enterprise trust requires an enterprise lab",
  );
  const serviceExit = new AbortController();
  signal = AbortSignal.any([signal ?? AbortSignal.timeout(240_000), serviceExit.signal]);
  signal.throwIfAborted();
  const work = await mkdtemp("/tmp/heimdall-issuer-");
  const data = join(work, "data");
  const bootstrap = join(work, "bootstrap");
  const passwordFile = join(work, "pg-password");
  let postgres;
  let issuerProcess;
  try {
    await mkdir(bootstrap, { mode: 0o700 });
    const postgresPort = await getLoopbackPort();
    const rootPassword = password();
    await writeFile(passwordFile, rootPassword + "\n", { mode: 0o600 });
    assert(
      await command(
        "initdb",
        ["-D", data, "-U", postgresUser, "--auth=scram-sha-256", "--pwfile", passwordFile],
        { signal },
      ),
      "Issuer lab: PostgreSQL initialization failed",
    );
    await rm(passwordFile);
    postgres = start("postgres", [
      "-D",
      data,
      "-h",
      loopback,
      "-p",
      String(postgresPort),
      "-k",
      "",
    ]);
    void postgres.closed.then(() => serviceExit.abort(new Error("Issuer lab: PostgreSQL exited")));
    const connect = [
      "-h",
      loopback,
      "-p",
      String(postgresPort),
      "-U",
      postgresUser,
      "-d",
      "postgres",
    ];
    await waitFor(
      () => command("pg_isready", [...connect, "-t", "2"], { signal }),
      "PostgreSQL process",
      60_000,
      signal,
    );

    const databasePassword = password();
    assert(
      await command("psql", ["-X", "-w", ...connect, "-v", "ON_ERROR_STOP=1", "-f", "-"], {
        env: { ...toolEnvironment, PGPASSWORD: rootPassword, PGCONNECT_TIMEOUT: "2" },
        // The identifiers are fixed, and password() uses a SQL-safe alphabet.
        input: `CREATE ROLE ${probeDatabase} LOGIN PASSWORD '${databasePassword}';\nCREATE DATABASE ${probeDatabase} OWNER ${probeDatabase};\n`,
        signal,
      }),
      "Issuer lab: dedicated probe database setup failed",
    );
    const databaseURL = new URL(`postgresql://${loopback}:${postgresPort}/${probeDatabase}`);
    databaseURL.username = probeDatabase;
    databaseURL.password = databasePassword;
    databaseURL.searchParams.set("sslmode", "disable");

    const port = await getLoopbackPort();
    const origin = `http://${loopback}:${port}`;
    const issuer = new URL(origin);
    const settings = issuerEnvironment(issuer, {
      port,
      databaseHost: loopback,
      databasePort: postgresPort,
      rootPassword,
      bootstrap,
    });
    issuerProcess = start("zitadel", ["start-from-init", "--masterkeyFromEnv"], {
      env: {
        ...toolEnvironment,
        ...settings,
        ...(enterpriseCertificate ? { SSL_CERT_FILE: enterpriseCertificate } : {}),
        ...(enterpriseDirectory
          ? isolatedEnterpriseNetwork(enterpriseProcessAddress, "process")
          : {}),
        // A single local process can use its hostname. The upstream fallback
        // asks a public cloud metadata endpoint if no private IPv4 is available.
        ZITADEL_MACHINE_IDENTIFICATION_PRIVATEIP_ENABLED: "false",
        ZITADEL_MACHINE_IDENTIFICATION_HOSTNAME_ENABLED: "true",
        ZITADEL_MACHINE_IDENTIFICATION_WEBHOOK_ENABLED: "false",
      },
    });
    void issuerProcess.closed.then(() =>
      serviceExit.abort(new Error("Issuer lab: ZITADEL exited")),
    );
    const credentials = await issuerCredentials(origin, issuer, bootstrap, signal);
    await rm(bootstrap, { recursive: true, force: true });
    const databaseAdmin = needsAdmin ? new URL(databaseURL.href) : null;
    if (databaseAdmin) {
      databaseAdmin.pathname = "/postgres";
      databaseAdmin.username = postgresUser;
      databaseAdmin.password = rootPassword;
    }
    return await runCallback(
      callback,
      {
        ...credentials,
        databaseURL: databaseURL.href,
        ...(databaseAdmin ? { databaseAdminURL: databaseAdmin.href } : {}),
        signal,
      },
      signal,
    );
  } finally {
    const stopped = await Promise.allSettled([
      stop(issuerProcess, "SIGTERM"),
      stop(postgres, "SIGINT"),
    ]);
    await rm(work, { recursive: true, force: true });
    await assert.rejects(stat(work), { code: "ENOENT" });
    assert(
      stopped.every(({ status }) => status === "fulfilled"),
      "Issuer lab: child process cleanup failed",
    );
  }
}
