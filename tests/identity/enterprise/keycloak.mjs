import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  enterpriseDockerHost,
  enterpriseProcessAddress,
} from "../../issuer/enterprise-network.mjs";
import { getLoopbackPort, password, waitFor } from "../../issuer/lifecycle.mjs";

import { trustedFixtureFetch } from "./tls.mjs";

const execute = promisify(execFile);
export const keycloakVersion = "26.8.2";

async function shutdown(service) {
  if (!service) return;
  service.child.kill("SIGTERM");
  const closed = service.closed.then(() => true);
  if (await Promise.race([closed, delay(5_000, false, { ref: false })])) return;
  service.child.kill("SIGKILL");
  assert(
    await Promise.race([closed, delay(5_000, false, { ref: false })]),
    "Keycloak fixture process leaked",
  );
}

// The caller supplies a verified 26.8.2 distribution. Keep all writable state under the trial directory.
export async function withKeycloak(callback, { home, network = "process", signal, tls }) {
  assert(
    typeof home === "string" && home.length > 0,
    "Set HEIMDALL_TEST_KEYCLOAK_HOME to the verified Keycloak distribution",
  );
  assert(["docker", "process"].includes(network), "Unknown issuer fixture network");
  signal?.throwIfAborted();
  const work = await mkdtemp(join(tmpdir(), "heimdall-keycloak-"));
  let service;
  try {
    const installation = join(work, "keycloak");
    await cp(home, installation, { recursive: true });
    const command = join(installation, "bin", "kc.sh");
    const env = {
      PATH: process.env.PATH,
      ...(process.env.JAVA_HOME ? { JAVA_HOME: process.env.JAVA_HOME } : {}),
      LANG: "C.UTF-8",
      TZ: "UTC",
      JAVA_OPTS_KC_HEAP: "-Xms64m -Xmx448m",
    };
    const { stdout } = await execute(command, ["--version"], { env, timeout: 30_000 });
    assert(
      stdout.split("\n").some((line) => line.trim() === "Keycloak " + keycloakVersion),
      "Unexpected Keycloak distribution version",
    );
    const port = await getLoopbackPort();
    const listen = network === "process" ? enterpriseProcessAddress : "127.0.0.1";
    const scheme = tls ? "https://" : "http://";
    const origin = scheme + listen + ":" + port;
    const publicOrigin = network === "docker" ? scheme + enterpriseDockerHost + ":" + port : origin;
    const fetchFixture = trustedFixtureFetch(origin, tls?.caBytes);
    const administrator = "enterprise-fixture";
    const secret = password();
    const child = spawn(
      command,
      [
        "start-dev",
        "--db=dev-mem",
        "--http-host=" + listen,
        ...(tls
          ? [
              "--http-enabled=false",
              "--https-port=" + port,
              "--https-certificate-file=" + tls.certificate,
              "--https-certificate-key-file=" + tls.privateKey,
            ]
          : ["--http-port=" + port]),
        "--hostname=" + publicOrigin,
      ],
      {
        cwd: installation,
        env: {
          ...env,
          KC_BOOTSTRAP_ADMIN_USERNAME: administrator,
          KC_BOOTSTRAP_ADMIN_PASSWORD: secret,
        },
        signal,
        stdio: "ignore",
      },
    );
    child.on("error", () => {});
    service = { child, closed: new Promise((resolve) => child.once("close", resolve)) };

    await waitFor(
      async () => {
        assert(
          child.exitCode === null && child.signalCode === null,
          "Keycloak exited before readiness",
        );
        try {
          const response = await fetchFixture(
            origin + "/realms/master/.well-known/openid-configuration",
            {
              redirect: "error",
              signal: AbortSignal.timeout(2_000),
            },
          );
          await response.body?.cancel();
          return response.ok;
        } catch {
          return false;
        }
      },
      "Keycloak discovery",
      120_000,
      signal,
    );

    let adminToken;
    let adminTokenUntil = 0;
    async function adminCredential() {
      if (adminToken && Date.now() < adminTokenUntil) return adminToken;
      const requestedAt = Date.now();
      const tokenResponse = await fetchFixture(
        origin + "/realms/master/protocol/openid-connect/token",
        {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "password",
            client_id: "admin-cli",
            username: administrator,
            password: secret,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        },
      );
      assert.equal(tokenResponse.status, 200, "Keycloak administrator login failed");
      const { access_token: token, expires_in: expiresIn } = await tokenResponse.json();
      assert(
        typeof token === "string" && token.length > 0,
        "Keycloak administrator did not authenticate",
      );
      const lifetime = Number(expiresIn);
      assert(
        Number.isFinite(lifetime) && lifetime > 0,
        "Keycloak administrator token expiry unavailable",
      );
      adminToken = token;
      adminTokenUntil = requestedAt + Math.max(0, lifetime * 1000 - 5000);
      return adminToken;
    }
    await adminCredential();
    async function api(method, path, body) {
      const response = await fetchFixture(origin + path, {
        method,
        headers: {
          authorization: "Bearer " + (await adminCredential()),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
      });
      assert(response.ok, "Keycloak fixture configuration refused, HTTP " + response.status);
      return response.status === 204 || response.status === 201 ? undefined : response.json();
    }
    return await callback({ origin, publicOrigin, api, fetch: fetchFixture });
  } finally {
    try {
      await shutdown(service);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
