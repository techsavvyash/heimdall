import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const versions = JSON.parse(
  await readFile(new URL("../../deploy/verification/versions.json", import.meta.url), "utf8"),
);
export const issuerImages = { zitadel: versions.zitadel.image, postgres: versions.postgres.image };

export async function waitFor(check, description, timeout, signal) {
  const end = Date.now() + timeout;
  do {
    signal?.throwIfAborted();
    if (await check()) return;
    await delay(250, undefined, { signal });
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

export const password = () => `Lab-Aa1!${randomBytes(24).toString("hex")}`;

export function issuerEnvironment(
  issuer,
  { port, databaseHost, databasePort, rootPassword, bootstrap },
) {
  const expiry = new Date(Date.now() + 3_600_000).toISOString();
  return {
    ZITADEL_PORT: String(port),
    ZITADEL_EXTERNALDOMAIN: issuer.hostname,
    ZITADEL_EXTERNALPORT: issuer.port || "443",
    ZITADEL_EXTERNALSECURE: String(issuer.protocol === "https:"),
    ZITADEL_TLS_ENABLED: "false",
    ZITADEL_MASTERKEY: randomBytes(16).toString("hex"),
    ZITADEL_DATABASE_POSTGRES_HOST: databaseHost,
    ZITADEL_DATABASE_POSTGRES_PORT: String(databasePort),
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
    ZITADEL_FIRSTINSTANCE_PATPATH: join(bootstrap, "admin.pat"),
    ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_MACHINE_USERNAME: "lab-login",
    ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_MACHINE_NAME: "Lab Login API",
    ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_PAT_EXPIRATIONDATE: expiry,
    ZITADEL_FIRSTINSTANCE_LOGINCLIENTPATPATH: join(bootstrap, "login.pat"),
    ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_REQUIRED: "true",
    ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_BASEURI: `${issuer.origin}/ui/v2/login/`,
    ZITADEL_OIDC_DEFAULTLOGINURLV2: `${issuer.origin}/ui/v2/login/login?authRequest=`,
    ZITADEL_LOG_LEVEL: "warn",
    ZITADEL_TELEMETRY_ENABLED: "false",
  };
}

export async function issuerCredentials(origin, issuer, bootstrap, signal) {
  const headers = { host: issuer.host, "x-forwarded-proto": issuer.protocol.slice(0, -1) };
  await waitFor(
    () => healthy(origin, "/debug/ready", { headers }),
    "ZITADEL readiness",
    120_000,
    signal,
  );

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
    signal,
  );
  return { issuer: issuer.origin, origin, adminToken, loginToken };
}
