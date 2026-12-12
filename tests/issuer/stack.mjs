import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  getLoopbackPort,
  issuerCredentials,
  issuerEnvironment,
  issuerImages,
  password,
  waitFor,
} from "./lifecycle.mjs";

export { getLoopbackPort } from "./lifecycle.mjs";

const execute = promisify(execFile);
const label = "org.heimdall.issuer-lab";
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

    const settings = issuerEnvironment(issuer, {
      port: 8080,
      databaseHost: "postgres",
      databasePort: 5432,
      rootPassword,
      bootstrap: "/bootstrap",
    });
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
    const credentials = await issuerCredentials(origin, issuer, bootstrap);
    await rm(bootstrap, { recursive: true, force: true });
    result = await callback(credentials);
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
