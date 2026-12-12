import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);
const label = "org.heimdall.issuer-lab";
const versions = JSON.parse(
  await readFile(new URL("../../deploy/verification/versions.json", import.meta.url), "utf8"),
);
export const issuerImages = { zitadel: versions.zitadel.image, postgres: versions.postgres.image };

async function docker(args, env, timeout = 30_000) {
  try {
    const { stdout } = await execute("docker", args, {
      env: { ...process.env, ...env },
      timeout,
    });
    return stdout.trim();
  } catch {
    // Command and Docker output can contain disposable credentials.
    throw new Error(`Issuer lab: Docker ${args.slice(0, 2).join(" ")} failed`);
  }
}

async function waitFor(check, description, timeout) {
  const end = Date.now() + timeout;
  do {
    if (await check()) return;
    await delay(250);
  } while (Date.now() < end);
  throw new Error(`Issuer lab: timed out waiting for ${description}`);
}

function healthy(origin, path, { method, headers, body }) {
  return new Promise((resolve) => {
    const probe = request(
      new URL(path, origin),
      { method, headers, signal: AbortSignal.timeout(2_000) },
      (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      },
    );
    probe.on("error", () => resolve(false));
    probe.end(body);
  });
}

export async function getLoopbackPort() {
  const listener = createServer();
  return new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const { port } = listener.address();
      listener.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

const password = () => `Lab-Aa1!${randomBytes(24).toString("hex")}`;

async function removeDockerResources(run) {
  const selects = ["--filter", `label=${label}=${run}`, "--quiet"];
  const remaining = (type) =>
    docker([type, "ls", ...(type === "container" ? ["--all"] : []), ...selects]);
  const containers = await remaining("container");
  if (containers)
    await docker(["container", "rm", "--force", "--volumes", ...containers.split(/\s+/)]);
  const networks = await remaining("network");
  if (networks) await docker(["network", "rm", ...networks.split(/\s+/)]);
  assert(
    !(await remaining("container")) && !(await remaining("network")),
    "Issuer lab resources leaked",
  );
}

export async function withIssuer(callback, { externalURL } = {}) {
  const requested = externalURL === undefined ? null : new URL(externalURL);
  assert(
    !requested ||
      (requested.origin === externalURL &&
        ["127.0.0.1", "localhost"].includes(requested.hostname) &&
        requested.protocol === "https:"),
    "External issuer must be an HTTPS loopback origin",
  );

  const run = `heimdall-issuer-${randomUUID()}`;
  const postgres = `${run}-postgres`;
  const api = `${run}-zitadel`;
  const ownership = ["--label", `${label}=${run}`];
  const bootstrap = await mkdtemp(join(tmpdir(), "heimdall-issuer-"));
  let failed;
  let result;
  try {
    const port = await getLoopbackPort();
    const origin = `http://127.0.0.1:${port}`;
    const issuer = requested ?? new URL(origin);
    const rootPassword = password();

    await docker(["network", "create", ...ownership, run]);
    await docker(
      [
        "run",
        "--detach",
        "--name",
        postgres,
        ...ownership,
        "--network",
        run,
        "--network-alias",
        "postgres",
        "--tmpfs",
        "/var/lib/postgresql/data:rw,nosuid,nodev,size=512m",
        "--env",
        "POSTGRES_PASSWORD",
        issuerImages.postgres,
      ],
      { POSTGRES_PASSWORD: rootPassword },
      120_000,
    );
    await waitFor(
      () =>
        docker(["exec", postgres, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]).then(
          () => true,
          () => false,
        ),
      "PostgreSQL",
      60_000,
    );

    const expiry = new Date(Date.now() + 3_600_000).toISOString();
    const settings = {
      ZITADEL_PORT: "8080",
      ZITADEL_EXTERNALDOMAIN: issuer.hostname,
      ZITADEL_EXTERNALPORT: issuer.port || "443",
      ZITADEL_EXTERNALSECURE: String(issuer.protocol === "https:"),
      ZITADEL_TLS_ENABLED: "false",
      ZITADEL_MASTERKEY: randomBytes(16).toString("hex"),
      ZITADEL_DATABASE_POSTGRES_HOST: "postgres",
      ZITADEL_DATABASE_POSTGRES_PORT: "5432",
      ZITADEL_DATABASE_POSTGRES_DATABASE: "zitadel",
      ZITADEL_DATABASE_POSTGRES_USER_USERNAME: "zitadel",
      ZITADEL_DATABASE_POSTGRES_USER_PASSWORD: password(),
      ZITADEL_DATABASE_POSTGRES_USER_SSL_MODE: "disable",
      ZITADEL_DATABASE_POSTGRES_ADMIN_USERNAME: "postgres",
      ZITADEL_DATABASE_POSTGRES_ADMIN_PASSWORD: rootPassword,
      ZITADEL_DATABASE_POSTGRES_ADMIN_SSL_MODE: "disable",
      ZITADEL_DATABASE_POSTGRES_ADMIN_EXISTINGDATABASE: "postgres",
      ZITADEL_FIRSTINSTANCE_INSTANCENAME: "Heimdall Issuer Lab",
      ZITADEL_FIRSTINSTANCE_ORG_NAME: "Heimdall Issuer Lab",
      ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORD: password(),
      ZITADEL_FIRSTINSTANCE_ORG_MACHINE_MACHINE_USERNAME: "lab-admin",
      ZITADEL_FIRSTINSTANCE_ORG_MACHINE_MACHINE_NAME: "Lab administrator",
      ZITADEL_FIRSTINSTANCE_ORG_MACHINE_PAT_EXPIRATIONDATE: expiry,
      ZITADEL_FIRSTINSTANCE_PATPATH: "/bootstrap/admin.pat",
      ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_MACHINE_USERNAME: "lab-login",
      ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_MACHINE_NAME: "Lab Login API",
      ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_PAT_EXPIRATIONDATE: expiry,
      ZITADEL_FIRSTINSTANCE_LOGINCLIENTPATPATH: "/bootstrap/login.pat",
      ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_REQUIRED: "true",
      ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_BASEURI: `${issuer.origin}/ui/v2/login/`,
      ZITADEL_OIDC_DEFAULTLOGINURLV2: `${issuer.origin}/ui/v2/login/login?authRequest=`,
      ZITADEL_LOG_LEVEL: "warn",
      ZITADEL_TELEMETRY_ENABLED: "false",
    };
    await docker(
      [
        "run",
        "--detach",
        "--name",
        api,
        ...ownership,
        "--network",
        run,
        "--user",
        "0",
        "--publish",
        `127.0.0.1:${port}:8080`,
        "--mount",
        `type=bind,src=${bootstrap},dst=/bootstrap`,
        ...Object.keys(settings).flatMap((key) => ["--env", key]),
        issuerImages.zitadel,
        "start-from-init",
        "--masterkeyFromEnv",
      ],
      settings,
      120_000,
    );
    const headers = { host: issuer.host, "x-forwarded-proto": issuer.protocol.slice(0, -1) };
    await waitFor(() => healthy(origin, "/debug/ready", { headers }), "ZITADEL readiness", 120_000);

    const [adminToken, loginToken] = await Promise.all(
      ["admin.pat", "login.pat"].map(async (name) =>
        (await readFile(join(bootstrap, name), "utf8")).trim(),
      ),
    );
    assert(
      adminToken.length && loginToken.length && adminToken !== loginToken,
      "Expected separate bootstrap credentials",
    );
    // The REST gateway can briefly report 503 after the debug route is ready.
    // Check it with a read-only request before running any provisioning mutations.
    await waitFor(
      () =>
        healthy(origin, "/v2/organizations/_search", {
          method: "POST",
          headers: {
            ...headers,
            authorization: `Bearer ${adminToken}`,
            "content-type": "application/json",
            "content-length": "2",
          },
          body: "{}",
        }),
      "ZITADEL REST gateway",
      30_000,
    );
    await rm(bootstrap, { recursive: true, force: true });
    result = await callback({ issuer: issuer.origin, origin, adminToken, loginToken });
  } catch (error) {
    failed = { error };
  }
  const cleanup = await Promise.allSettled([
    removeDockerResources(run),
    rm(bootstrap, { recursive: true, force: true }),
  ]);
  const errors = cleanup.filter(({ status }) => status === "rejected").map(({ reason }) => reason);
  if (errors.length) {
    throw new AggregateError(
      failed ? [failed.error, ...errors] : errors,
      "Issuer lab cleanup failed",
    );
  }
  if (failed) throw failed.error;
  return result;
}
