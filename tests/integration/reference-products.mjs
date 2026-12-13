import { verifyRestoredReference } from "./reference-restore.mjs";
import { monitorReferenceStartup, referenceProbe } from "./reference-readiness.mjs";
import { request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

export function coordinateSCIMDisable(directory, scheduled) {
  const ready = new Map();
  const completed = Promise.withResolvers();
  const replayed = Promise.withResolvers();
  const fresh = new Map();
  // One product can fail during setup before either product reaches the rendezvous.
  void completed.promise.catch(() => {});
  void replayed.promise.catch(() => {});
  return {
    fail(error) {
      completed.reject(error);
      replayed.reject(error);
    },
    async replay(product, verify) {
      fresh.set(product, verify);
      if (fresh.size === 2) {
        try {
          await directory.setActive(false);
          for (const verify of fresh.values()) await verify();
          replayed.resolve();
        } catch (error) {
          replayed.reject(error);
        }
      }
      await replayed.promise;
    },
    async join(product, session) {
      ready.set(product, session);
      if (ready.size === 2) {
        try {
          const ledger = ready.get("ledger");
          const support = ready.get("support");
          if (scheduled) {
            await ledger.seedDirectoryJob();
            await support.seedDirectoryJob();
          }
          const started = performance.now();
          await directory.setActive(false);
          if (scheduled) {
            await ledger.finishDirectoryJob(started);
            await support.assertObservationMissing();
            await delay(Math.max(0, 61000 - (performance.now() - started)));
            await support.assertMissedObservationDenial(started);
            await support.assertObservationMissing();
            await support.finishDirectoryJob(started);
          } else {
            await ledger.observeDisable(started);
            await support.observeDisable(started);
            await support.withCleanupOutage(async () => {
              await ledger.confirmCleanup();
              await support.assertStillDeniedWithGrants();
            });
            await support.confirmCleanup();
          }
          await directory.captureFirstDisable?.();
          await directory.setActive(true);
          completed.resolve();
        } catch (error) {
          completed.reject(error);
        }
      }
      await completed.promise;
    },
  };
}

export async function verifyReferenceProduct(input, authorize) {
  const {
    config,
    manifest,
    clientSecret,
    apiAudience,
    user,
    recipient,
    runId,
    otherWorkspace,
    exportToken,
    otherProductToken,
    federation,
    scim,
    roleAssignments,
    readMemberRelations,
    grantNamedMembership,
    restoreIdentity,
  } = input;
  const ledger = config.productId === "ledger";
  const functional = Boolean(process.env.HEIMDALL_FUNCTIONAL_PORT);
  const port = functional
    ? Number(
        ledger
          ? process.env.HEIMDALL_FUNCTIONAL_LEDGER_PORT
          : process.env.HEIMDALL_FUNCTIONAL_SUPPORT_PORT,
      )
    : ledger
      ? 18640
      : 18641;
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  const remote = process.env.HEIMDALL_REFERENCE_RAILWAY === "1";
  const existing = process.env.HEIMDALL_PROBE_EXISTING_WORKSPACES === "1";
  const measure = process.env.HEIMDALL_PROBE_ADAPTER_COST === "1";
  const endpoint = remote
    ? new URL(manifest.clients.web.redirectUris[0]).origin
    : `http://127.0.0.1:${port}`;
  const callback = manifest.clients.web.redirectUris[0];
  const host = new URL(callback).host;
  const origin = new URL(callback).origin;
  const db = process.env.HEIMDALL_REFERENCE_DATABASE_URL;
  assert(db || remote);
  assert(!measure || (!remote && !existing && !scim && !federation && !restoreIdentity));
  assert(
    !existing || (!remote && !scim && !federation && !grantNamedMembership && !restoreIdentity),
  );
  assert(!restoreIdentity || (!remote && !scim && !federation && !grantNamedMembership));
  const principal =
    "user:" + Buffer.from(JSON.stringify([config.issuer, user])).toString("base64url");
  const schema = ledger ? "ledger" : "support";
  const seed = ledger
    ? "INSERT INTO ledger.invoices VALUES ('acme','acme-invoice',500),('globex','globex-invoice',800)"
    : "INSERT INTO support.tickets VALUES ('acme','acme-ticket','Acme ticket'),('globex','globex-ticket','Globex ticket')";
  async function executeSQL(statement) {
    let sql;
    if (remote && !process.env.HEIMDALL_REFERENCE_SQL_DATABASE_URL) {
      sql = spawn(
        "railway",
        [
          "ssh",
          "--environment",
          "verification",
          "--service",
          "capability-postgres",
          "--identity-file",
          process.env.HEIMDALL_REFERENCE_SSH_KEY,
          "--",
          "psql -XqAt -U heimdall_probe -d heimdall_phase4_reference -v ON_ERROR_STOP=1 -v VERBOSITY=verbose",
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
    } else {
      const database = new URL(remote ? process.env.HEIMDALL_REFERENCE_SQL_DATABASE_URL : db);
      if (remote) {
        assert.equal(database.hostname, "127.0.0.1");
        assert.equal(database.pathname, "/heimdall_phase4_reference");
      }
      sql = spawn("psql", ["-XqAt", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose"], {
        env: {
          ...process.env,
          PGHOST: database.hostname,
          PGPORT: database.port,
          PGUSER: decodeURIComponent(database.username),
          PGPASSWORD: decodeURIComponent(database.password),
          PGDATABASE: database.pathname.slice(1),
          PGSSLMODE: database.searchParams.get("sslmode") ?? "require",
          PGOPTIONS: "",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
    }
    let sqlDiagnostic = "";
    let output = "";
    sql.stdout.setEncoding("utf8");
    sql.stdout.on("data", (chunk) => {
      output += chunk;
    });
    sql.stderr.setEncoding("utf8");
    sql.stderr.on("data", (chunk) => {
      sqlDiagnostic = (sqlDiagnostic + chunk).slice(-8192);
    });
    sql.stdin.end(statement);
    const [sqlCode] = await once(sql, "close");
    const sqlState =
      /ERROR:\s+([A-Z0-9]{5}):/.exec(sqlDiagnostic)?.[1] ?? "connection or client error";
    assert.equal(sqlCode, 0, "Reference fixture SQL failed for " + schema + ": " + sqlState);
    return output.trim();
  }
  assert(/^[A-Za-z0-9:_-]+$/.test(principal));
  if (federation) assert(/^[A-Za-z0-9:_-]+$/.test(federation.principal));
  await executeSQL(
    existing
      ? seed + " ON CONFLICT DO NOTHING;"
      : `
    INSERT INTO heimdall_managed.workspaces(product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at)
    VALUES ('${schema}','verification','acme','Acme','active',false,1,1), ('${schema}','verification','globex','Globex','active',false,1,1) ON CONFLICT DO NOTHING;
    INSERT INTO heimdall_managed.membership_candidates(product_id,environment,workspace_id,identity_hash,principal,observed_at)
    SELECT '${schema}','verification',workspace,sha256(convert_to('${principal}','UTF8')),'${principal}',1 FROM (VALUES ('acme'),('globex')) c(workspace);
    ${seed} ON CONFLICT DO NOTHING;
    ${
      federation?.sharedPolicy
        ? `INSERT INTO heimdall_managed.workspaces(product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at)
       VALUES ('${schema}','verification','acme-peer','Acme peer','active',false,1,1) ON CONFLICT DO NOTHING;`
        : ""
    }
    ${
      federation
        ? `INSERT INTO heimdall_managed.membership_candidates(product_id,environment,workspace_id,identity_hash,principal,observed_at)
      VALUES ('${schema}','verification','globex',sha256(convert_to('${federation.principal}','UTF8')),'${federation.principal}',1);`
        : ""
    }
  `,
  );
  const runtimeDB = remote
    ? process.env[
        ledger ? "HEIMDALL_REFERENCE_LEDGER_DATABASE" : "HEIMDALL_REFERENCE_SUPPORT_DATABASE"
      ]
    : (process.env.HEIMDALL_REFERENCE_OPERATOR_RUNTIME_DB ??
      db + "&options=-c%20role%3Dheimdall_public_runtime");
  assert(runtimeDB);
  const exportDB = remote
    ? process.env.HEIMDALL_REFERENCE_EXPORT_DATABASE
    : (process.env.HEIMDALL_REFERENCE_OPERATOR_EXPORT_DB ??
      db + "&options=-c%20role%3Dheimdall_reference_export");
  const ledgerEntry = process.env.HEIMDALL_REFERENCE_LEDGER_ENTRY ?? "examples/ledger/server.mjs";
  const watch = process.env.HEIMDALL_PROBE_REFERENCE_WATCH === "1";
  assert(!watch || (!remote && !process.env.HEIMDALL_REFERENCE_LEDGER_ENTRY));
  const cmd = ledger
    ? [process.execPath, watch ? ["--watch", ledgerEntry] : [ledgerEntry]]
    : watch
      ? [
          "air",
          [
            "-build.cmd",
            'go -C examples/support build -o "$HEIMDALL_REFERENCE_SUPPORT_BINARY" .',
            "-build.bin",
            process.env.HEIMDALL_REFERENCE_SUPPORT_BINARY,
            "-build.include_dir",
            "examples/support,sdk/go",
            "-build.include_ext",
            "go,mod,sum",
            "-build.stop_on_error",
            "true",
            "-tmp_dir",
            dirname(process.env.HEIMDALL_REFERENCE_SUPPORT_BINARY),
          ],
        ]
      : [process.env.HEIMDALL_REFERENCE_SUPPORT_BINARY, []];
  const previousEntry =
    process.env[
      ledger
        ? "HEIMDALL_REFERENCE_PREVIOUS_LEDGER_ENTRY"
        : "HEIMDALL_REFERENCE_PREVIOUS_SUPPORT_BINARY"
    ];
  assert(!previousEntry || (!remote && !existing && !scim && !federation && !restoreIdentity));
  const previousCmd = previousEntry
    ? ledger
      ? [process.execPath, [previousEntry]]
      : [previousEntry, []]
    : cmd;
  const setupDirectory = process.env.HEIMDALL_REFERENCE_SETUP_DIR;
  const recordKey = setupDirectory
    ? readFileSync(join(setupDirectory, schema + ".key"))
    : remote
      ? randomBytes(32)
      : Buffer.alloc(32, 7);
  const variables = {
    PORT: String(port),
    ...(!remote ? { HEIMDALL_REFERENCE_LOOPBACK: "1", HEIMDALL_VERIFICATION_RUN: runId } : {}),
    ...(exportDB ? { HEIMDALL_EXPORT_DATABASE_URL: exportDB } : {}),
    DATABASE_URL: runtimeDB,
    HEIMDALL_KEY_DATABASE_URL: runtimeDB,
    [ledger ? "LEDGER_DATABASE_URL" : "SUPPORT_DATABASE_URL"]: runtimeDB,
    HEIMDALL_CONFIG: JSON.stringify(config),
    HEIMDALL_MANIFEST: JSON.stringify(manifest),
    HEIMDALL_CALLBACK_URL: callback,
    HEIMDALL_POLICY_VERSION: "reference-v1",
    HEIMDALL_WORKSPACE_CREATOR_SUBJECT: user,
    HEIMDALL_REFERENCE_MEMBER_SUBJECT: recipient,
    ...(existing ? { HEIMDALL_REFERENCE_EXISTING_WORKSPACES: "1" } : {}),
    HEIMDALL_REFERENCE_STRICT_SSO: existing || grantNamedMembership ? "0" : "1",
    ...(restoreIdentity || previousEntry || process.env.HEIMDALL_PROBE_PRODUCT_SIEM === "1"
      ? { HEIMDALL_REFERENCE_SIEM: "1" }
      : {}),
    ...(federation
      ? {
          HEIMDALL_TENANT_SSO_POLICIES: JSON.stringify(federation.policies),
          HEIMDALL_FEDERATION_CREDENTIAL: federation.credential,
        }
      : {}),
    ...(federation?.providerSetup
      ? {
          HEIMDALL_PROVIDER_SETTINGS: JSON.stringify({
            [federation.providerSetup.workspace]: {
              organizationId:
                federation.policies[federation.providerSetup.workspace].organizationId,
              testSubject: federation.providerSetup.subject,
            },
          }),
          HEIMDALL_PROVIDER_SETTINGS_TOKEN: federation.providerSetup.token,
        }
      : {}),
    ...(federation?.cleanup
      ? {
          HEIMDALL_DIRECTORY_OPERATOR_SUBJECT: federation.cleanup.operator,
          HEIMDALL_DIRECTORY_ORGANIZATION: federation.cleanup.organizationId,
          HEIMDALL_DIRECTORY_WORKSPACES: '["globex"]',
        }
      : {}),
    HEIMDALL_CLIENT_SECRET: clientSecret,
    HEIMDALL_OPENFGA_KEY: process.env.HEIMDALL_PROBE_OPENFGA_KEY,
    HEIMDALL_RECORD_KEY_ID: "fixture",
    HEIMDALL_RECORD_KEYS: JSON.stringify({ fixture: recordKey.toString("base64") }),
    HEIMDALL_CURSOR_KEY: randomBytes(32).toString("base64"),
    HEIMDALL_ZITADEL_API_AUDIENCE: apiAudience,
  };
  let child, startup, browser;
  if (functional) {
    assert(grantNamedMembership);
    assert(!remote && !federation && !scim && !existing && !setupDirectory && !previousEntry);
    assert.equal(process.env.HEIMDALL_PROBE_REVOCATION_RACE, "1");
    assert.equal(process.env.HEIMDALL_PROBE_BUSINESS_WRITE, "1");
  }
  const stop = async () => {
    if (child && !startup.exited()) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
  };
  const start = (overrides = {}, [executable, args] = cmd) => {
    // Only forward execution and certificate settings. The provisioning
    // driver also has administrative database and Login API credentials.
    const inherited = setupDirectory
      ? {}
      : Object.fromEntries(
          Object.entries(process.env).filter(([name]) =>
            /^(HOME|PATH|LANG|TMPDIR|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|GODEBUG|GOFLAGS|GOTOOLCHAIN|GOPATH|GOCACHE|GOMODCACHE|HEIMDALL_REFERENCE_SUPPORT_BINARY)$/.test(
              name,
            ),
          ),
        );
    child = spawn(executable, args, {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...inherited, ...variables, ...overrides },
    });
    startup = monitorReferenceStartup(child);
  };
  let publishPolicies;
  if (remote) {
    const fingerprint = createHash("sha256")
      .update("heimdall.record-key-usage.v1\0")
      .update(recordKey)
      .digest("hex");
    const registration = spawnSync(
      "railway",
      [
        "ssh",
        "--environment",
        "verification",
        "--service",
        "capability-postgres",
        "--identity-file",
        process.env.HEIMDALL_REFERENCE_SSH_KEY,
        "--",
        "psql -Xq -U heimdall_probe -d heimdall_phase4_reference -v ON_ERROR_STOP=1",
      ],
      {
        input: `INSERT INTO heimdall_keys.record_key_usage(fingerprint,encryption_limit) VALUES(decode('${fingerprint}','hex'),100000);
`,
        stdio: ["pipe", "ignore", "ignore"],
      },
    );
    assert.equal(registration.status, 0, "Key registration failed");
    const service = "reference-" + schema;
    const context = ["--service", service, "--environment", "verification"];
    const runRailway = async (args, timeout, input = "") => {
      const proc = spawn("railway", args, {
        stdio: ["pipe", "ignore", "ignore"],
        signal: AbortSignal.timeout(timeout),
      });
      proc.stdin.on("error", () => {});
      proc.stdin.end(input);
      return (await once(proc, "close"))[0];
    };
    const setVariable = async (key, value) => {
      const status = await runRailway(
        ["variable", "set", ...context, "--skip-deploys", "--stdin", key],
        30000,
        value,
      );
      assert.equal(status, 0, `Could not set ${service} variable ${key}`);
    };
    const deploy = async () => {
      const status = await runRailway(["up", ...context, "--detach"], 60000);
      assert.equal(status, 0, "Reference deployment submission failed");
    };
    publishPolicies = async (policies, revisionRun) => {
      await setVariable("HEIMDALL_TENANT_SSO_POLICIES", JSON.stringify(policies));
      await setVariable("HEIMDALL_VERIFICATION_RUN", revisionRun);
      await deploy();
    };
    for (const [key, value] of Object.entries({
      ...variables,
      HEIMDALL_VERIFICATION_RUN: runId,
      RAILWAY_DOCKERFILE_PATH: `examples/${schema}/Dockerfile`,
    })) {
      await setVariable(key, value);
    }
    await deploy();
  } else {
    start({}, previousCmd);
    publishPolicies = async (policies) => {
      await stop();
      variables.HEIMDALL_TENANT_SSO_POLICIES = JSON.stringify(policies);
      start();
    };
  }
  const request = (path, options = {}) =>
    remote
      ? fetch(endpoint + path, {
          ...options,
          redirect: "manual",
          signal: AbortSignal.timeout(25000),
        })
          .then(async (response) => {
            // Drain ignored response bodies so the probe can reuse its HTTPS connections.
            const body = response.body ? await response.arrayBuffer() : null;
            return new Response(body, response);
          })
          .catch((error) => {
            throw new Error(
              `${schema} ${options.method ?? "GET"} ${path.split("?")[0]}: ${error.message}`,
              {
                cause: error,
              },
            );
          })
      : new Promise((resolve, reject) => {
          const request = httpRequest(
            endpoint + path,
            {
              ...options,
              signal: AbortSignal.timeout(15000),
              headers: { host, ...options.headers },
            },
            (response) => {
              const parts = [];
              response.on("data", (chunk) => parts.push(chunk));
              response.on("error", reject);
              response.on("end", () => {
                const headers = new Headers();
                for (let index = 0; index < response.rawHeaders.length; index += 2)
                  headers.append(response.rawHeaders[index], response.rawHeaders[index + 1]);
                resolve(
                  new Response(parts.length ? Buffer.concat(parts) : null, {
                    status: response.statusCode,
                    headers,
                  }),
                );
              });
            },
          );
          request.on("error", reject);
          request.end(options.body);
        });
  async function waitForDeployment(expectedRun) {
    let lastHTTP = "not-probed";
    for (let attempt = 0; attempt < (remote ? 180 : watch ? 150 : 50); attempt++) {
      if (startup?.exited()) break;
      const response = await request("/healthz").catch(() => null);
      const health = response?.ok ? await response.json().catch(() => null) : null;
      const observation = referenceProbe(response, health, expectedRun, functional, remote);
      lastHTTP = observation.category;
      if (lastHTTP === "http-2xx-ready") {
        startup?.stopRecording();
        return observation.deployment;
      }
      if (!response?.ok) await response?.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, remote ? 2000 : 200));
    }
    const product = ledger ? "Ledger" : "Support";
    const outcome = startup?.exited() ? "exited" : "timeout";
    const hint = startup?.stopRecording() ?? "not-captured";
    assert.fail(
      `Reference backend failed readiness (${product}, ${outcome}, last HTTP ${lastHTTP}, startup ${hint})`,
    );
  }
  try {
    const deployment = await waitForDeployment(runId);
    if (federation) {
      const expectStatus = async (path, status, cookie = "") => {
        const response = await request(path, {
          headers: { cookie, ...(remote ? { connection: "close" } : {}) },
        });
        assert.equal(response.status, status, `${schema} ${path.split("?")[0]} status`);
        return response;
      };
      const start = async (tenant, previous = "") => {
        const response = await expectStatus("/auth/federation?workspace=" + tenant, 303, previous);
        const binding = response.headers.getSetCookie()[0].split(";")[0];
        return {
          path: await authorize(response.headers.get("location"), tenant),
          cookie: [binding, previous].filter(Boolean).join("; "),
        };
      };
      const finish = async (flow) => {
        const response = await expectStatus(flow.path, 303, flow.cookie);
        return response.headers
          .getSetCookie()
          .find((value) => value.includes("-session="))
          .split(";")[0];
      };
      const shared = federation.sharedPolicy;
      if (shared) {
        const passwordStart = await expectStatus("/auth/start", 303);
        const passwordCookie = await finish({
          path: await shared.authorizePassword(passwordStart.headers.get("location")),
          cookie: passwordStart.headers.getSetCookie()[0].split(";")[0],
        });
        assert.deepEqual(
          await (await expectStatus("/workspaces/acme/roles", 200, passwordCookie)).json(),
          { roles: [] },
        );
        await expectStatus(
          `/workspaces/acme/${ledger ? "invoices" : "tickets"}`,
          403,
          passwordCookie,
        );
      }
      const before = await finish(await start("acme"));
      let cleanupRequest;
      const directory = federation.cleanup;
      if (directory) {
        assert([directory.subject, directory.organizationId].every((id) => /^[0-9]+$/.test(id)));
        const identity =
          "user:" +
          Buffer.from(JSON.stringify([config.issuer, directory.subject])).toString("base64url");
        const revision = await executeSQL(`
          BEGIN;
          INSERT INTO heimdall.identity_denials(product_id,environment,identity_hash,observed_at,reason)
          VALUES ('${schema}','verification',sha256(convert_to('${identity}','UTF8')),1,'inactive');
          INSERT INTO heimdall_directory.deactivations(product_id,environment,identity_hash,issuer,subject,organization_id,observed_at,reason)
          VALUES ('${schema}','verification',sha256(convert_to('${identity}','UTF8')),'${config.issuer}','${directory.subject}','${directory.organizationId}',1,'inactive') RETURNING revision;
          COMMIT;
        `);
        assert.match(revision, /^[1-9][0-9]*$/);
        cleanupRequest = (cookie, source = origin, extra = {}) =>
          request("/directory/cleanup", {
            method: "POST",
            headers: { cookie, origin: source, "content-type": "application/json" },
            body: JSON.stringify({ subject: directory.subject, revision, ...extra }),
          });
        assert.equal((await cleanupRequest("")).status, 401);
        assert.equal((await cleanupRequest(before)).status, 403);
        assert.equal((await directory.readRelations()).length, 2);
      }
      const page = await (await expectStatus("/workspaces?limit=1", 200, before)).json();
      assert.deepEqual(
        page.items.map(({ id }) => id),
        ["acme"],
      );
      assert(page.nextCursor, "fixture must issue an Acme cursor");
      const collection = ledger ? "invoices" : "tickets";
      await expectStatus("/workspaces/acme/" + collection, 200, before);
      await expectStatus("/workspaces/globex/" + collection, 403, before);
      const stale = await start("globex", before);
      const winner = await start("globex", before);
      const after = await finish(winner);
      assert.notEqual(after, before);
      await expectStatus(stale.path, 401, stale.cookie);
      await expectStatus(winner.path, 401, winner.cookie);
      await expectStatus("/workspaces", 401, before);
      await expectStatus("/workspaces?cursor=" + encodeURIComponent(page.nextCursor), 400, after);
      const next = await (await expectStatus("/workspaces", 200, after)).json();
      assert.deepEqual(
        next.items.map(({ id }) => id),
        ["globex"],
      );
      assert.deepEqual(await (await expectStatus("/workspaces/acme/roles", 200, after)).json(), {
        roles: [],
      });
      assert.deepEqual(await (await expectStatus("/workspaces/globex/roles", 200, after)).json(), {
        roles: [manifest.ownerRole],
      });
      await expectStatus("/workspaces/acme/" + collection, 403, after);
      await expectStatus("/workspaces/globex/" + collection, 200, after);
      if (directory) {
        assert.equal((await cleanupRequest(after, "https://unrelated.example")).status, 403);
        assert.equal((await cleanupRequest(after, origin, { workspace: "acme" })).status, 400);
        assert.equal((await directory.readRelations()).length, 2);
        const result = await cleanupRequest(after);
        assert.equal(result.status, 200, `${schema} strict directory cleanup`);
        assert.deepEqual(await result.json(), { status: "confirmed" });
        assert.deepEqual(await directory.readRelations(), []);
        assert.equal((await cleanupRequest(after)).status, 200);
        await expectStatus("/workspaces/globex/" + collection, 200, after);
      }
      const logout = await request("/auth/logout", {
        method: "POST",
        headers: { cookie: after, origin },
      });
      assert.equal(logout.status, 204);
      let providerSetupProof;
      if (federation.providerSetup) {
        const setup = federation.providerSetup;
        const { workspace } = setup;
        const policy = federation.policies[workspace];
        const version = randomBytes(16).toString("hex");
        const post = async (action, status, cookie, body, target = workspace) => {
          const response = await request(`/workspaces/${target}/enterprise/provider/${action}`, {
            method: "POST",
            headers: { cookie, origin, "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          assert.equal(
            response.status,
            status,
            `${schema} provider ${action} expected ${status}, got ${response.status} (${response.status >= 400 ? (await response.clone().json()).code : "ok"})`,
          );
          return response.json();
        };
        const owner = await finish(await start(workspace));
        const outsider = await finish(await start(workspace === "acme" ? "globex" : "acme"));
        const settings = { version, ...setup.settings };
        const providers = await setup.providers();
        assert(
          providers.includes(policy.providerId),
          "Provider list must include the existing organization provider",
        );
        await post("prepare", 403, outsider, settings);
        await post("prepare", 403, owner, settings, workspace === "acme" ? "globex" : "acme");
        await post("prepare", 400, owner, { ...settings, organizationId: "wrong" });
        assert.deepEqual(await setup.providers(), providers);
        // Model a committed provider create whose verified ID never reaches the product store.
        await executeSQL(`CREATE FUNCTION ${schema}.probe_lose_provider_id() RETURNS trigger
          LANGUAGE plpgsql AS $body$ BEGIN
            IF NEW.environment='verification' AND NEW.version='${version}' AND NEW.provider_id IS NOT NULL
            THEN RAISE EXCEPTION 'Injected product persistence failure'; END IF;
            RETURN NEW;
          END $body$;
          CREATE TRIGGER probe_lose_provider_id BEFORE UPDATE ON ${schema}.sso_candidates
          FOR EACH ROW EXECUTE FUNCTION ${schema}.probe_lose_provider_id();`);
        try {
          await post("prepare", 503, owner, settings);
          await post("prepare", 409, owner, settings);
          assert.equal(
            await executeSQL(`SELECT count(*) FROM ${schema}.sso_candidates
            WHERE environment='verification' AND workspace_id='${workspace}' AND version='${version}'
            AND dispatched AND provider_id IS NULL;`),
            "1",
          );
        } finally {
          await executeSQL(`DROP TRIGGER probe_lose_provider_id ON ${schema}.sso_candidates;
            DROP FUNCTION ${schema}.probe_lose_provider_id();`);
        }
        const created = (await setup.providers()).filter((id) => !providers.includes(id));
        assert.equal(created.length, 1, "Exactly one provider may be created");
        const readback = { ...settings };
        delete readback.clientSecret;
        await post("prepare", 409, owner, { ...readback, existingProviderId: policy.providerId });
        const candidate = await post("prepare", 200, owner, {
          ...readback,
          existingProviderId: created[0],
        });
        assert.equal(candidate.organizationId, policy.organizationId);
        assert.equal(candidate.protocol, policy.protocol);
        assert.equal(candidate.version, version);
        assert.deepEqual(await setup.providers(), [...providers, candidate.providerId].sort());
        await post("prepare", 409, owner, settings);
        assert.deepEqual(
          await post("prepare", 200, owner, {
            ...readback,
            existingProviderId: candidate.providerId,
          }),
          candidate,
        );
        assert.deepEqual(await setup.providers(), [...providers, candidate.providerId].sort());
        const activation = { version, expectedPolicyVersion: policy.policyVersion };
        await post("activate", 409, owner, activation);
        await post("test", 401, owner, { version });
        await setup.register(candidate);
        const workspacePath = `/workspaces/${workspace}/${collection}`;
        let verification;
        try {
          verification = await finish(await start(candidate.verificationWorkspaceId));
        } catch (error) {
          throw new Error(`${schema} candidate login failed: ${error.message}`, { cause: error });
        }
        await expectStatus(workspacePath, 403, verification);
        assert.deepEqual(
          (await (await expectStatus("/workspaces", 200, verification)).json()).items,
          [],
        );
        const staged = await start(workspace);
        await post("test", 200, verification, { version });
        assert.equal(
          (
            await request("/auth/logout", {
              method: "POST",
              headers: { cookie: verification, origin },
            })
          ).status,
          204,
        );
        await post("activate", 403, outsider, activation);
        await post("activate", 409, owner, { ...activation, expectedPolicyVersion: "stale" });
        const { eventId } = await post("activate", 200, owner, activation);
        assert.match(eventId, /^[a-f0-9-]{32,36}$/);
        candidate.activated = true;
        await expectStatus(workspacePath, 403, owner);
        await expectStatus(staged.path, 401, staged.cookie);
        await expectStatus("/auth/federation?workspace=" + candidate.verificationWorkspaceId, 401);
        const fresh = await finish(await start(workspace));
        await expectStatus(workspacePath, 200, fresh);
        await expectStatus(
          `/workspaces/${workspace === "acme" ? "globex" : "acme"}/${collection}`,
          403,
          fresh,
        );
        assert.equal(
          await executeSQL(`SELECT count(*) FROM ${schema}.sso_publications
          WHERE environment='verification' AND workspace_id='${workspace}' AND version='${version}'
          AND event_id='${eventId}' AND previous_version='${policy.policyVersion}' AND NOT exported;`),
          "1",
        );
        let auditDelivery;
        if (process.env.HEIMDALL_PROBE_POLICY_PUBLICATION_SIEM === "1") {
          const { stdout } = await promisify(execFile)(
            "python3",
            [
              "tests/integration/policy-publication-siem.py",
              schema,
              workspace,
              eventId,
              version,
              policy.policyVersion,
            ],
            { env: { ...process.env, ...variables }, timeout: 180000 },
          );
          auditDelivery = JSON.parse(stdout);
          assert.equal(auditDelivery.eventId, eventId);
          assert.equal(auditDelivery.indexed, true);
          assert.equal(
            await executeSQL(`SELECT count(*) FROM ${schema}.sso_publications p
            JOIN heimdall.audit_deliveries d ON d.environment=p.environment AND d.event_id=p.event_id
            WHERE p.environment='verification' AND p.workspace_id='${workspace}' AND p.event_id='${eventId}'
            AND p.exported AND d.product_id='${schema}' AND d.sink_id='siem' AND d.state='delivered';`),
            "1",
          );
        }
        providerSetupProof = {
          ...(auditDelivery ? { auditDelivery } : {}),
          protocol: candidate.protocol,
          version,
          eventId,
          scopeAndClaimChecked: true,
          lostProviderIdRecovered: true,
          activationRequiresTest: true,
          previousPolicyRejected: true,
          candidateCallbackRetired: true,
        };
      }
      let sharedPolicyProof;
      if (shared) {
        const acmePath = "/workspaces/acme/" + collection;
        const peerPath = "/workspaces/acme-peer/" + collection;
        const guest = await finish(await start("acme-peer"));
        await expectStatus(peerPath, 403, guest);
        assert.deepEqual(
          await (await expectStatus("/workspaces/acme-peer/roles", 200, guest)).json(),
          { roles: [] },
        );
        await shared.grantPeer();
        await expectStatus(peerPath, 200, guest);
        const acmeSession = await finish(await start("acme"));
        await expectStatus(acmePath, 200, acmeSession);
        const staged = await start("acme");
        const rotated = runId + "-policy";
        await publishPolicies(
          {
            ...federation.policies,
            acme: { ...federation.policies.acme, policyVersion: "switch-v2" },
          },
          rotated,
        );
        const rotatedDeployment = await waitForDeployment(rotated);
        await expectStatus(acmePath, 403, acmeSession);
        await expectStatus(peerPath, 200, guest);
        await expectStatus(staged.path, 401, staged.cookie);
        await expectStatus(acmePath, 200, await finish(await start("acme")));
        sharedPolicyProof = {
          passwordFallback: 403,
          guestWithoutGrant: 403,
          guestAfterGrant: 200,
          earlierPolicy: 403,
          pendingCallback: 401,
          unchangedPeer: 200,
          freshPolicy: 200,
          rotatedDeployment,
        };
      }
      return {
        product: schema,
        deployment,
        switch: "passed",
        ...(providerSetupProof ? { providerSetup: providerSetupProof } : {}),
        ...(sharedPolicyProof ? { sharedPolicy: sharedPolicyProof } : {}),
        ...(directory ? { strictDirectoryCleanup: "confirmed and replayed" } : {}),
        priorCookie: 401,
        staleCallback: 401,
        replay: 401,
        priorCursor: 400,
        discoveryBefore: "acme",
        discoveryAfter: "globex",
        resourceAfter: { acme: 403, globex: 200 },
      };
    }
    async function signIn(recipient = false, expectedStatus = 303) {
      const start = await request("/auth/start");
      assert.equal(start.status, 303, `Reference ${schema} login start returned ${start.status}`);
      const binding = start.headers.getSetCookie()[0].split(";")[0];
      const target = await authorize(start.headers.get("location"), recipient);
      const complete = await request(target.pathname + target.search, {
        headers: { cookie: binding },
      });
      assert.equal(
        complete.status,
        expectedStatus,
        `Reference ${schema} callback returned ${complete.status}`,
      );
      if (expectedStatus !== 303) {
        await complete.body?.cancel();
        return;
      }
      return complete.headers
        .getSetCookie()
        .find((value) => value.includes("-session="))
        .split(";")[0];
    }
    const cookie = await signIn();
    const headers = { cookie };
    const checkEffect = async (loggedOut) => {
      const { verifyBrowser } =
        await import("../../sdk/typescript/test/fixtures/effect-browser.mjs");
      await verifyBrowser({
        configJSON: variables.HEIMDALL_CONFIG,
        manifestJSON: variables.HEIMDALL_MANIFEST,
        policyVersion: variables.HEIMDALL_POLICY_VERSION,
        credentials: {
          clientSecret: async () => clientSecret,
          openfgaKey: async () => variables.HEIMDALL_OPENFGA_KEY,
        },
        cookie,
        sessionOptions: {
          callbackUrl: callback,
          returnTo: "/workspaces",
          zitadelAPIAudience: apiAudience,
        },
        databaseURL: runtimeDB,
        keyId: variables.HEIMDALL_RECORD_KEY_ID,
        key: recordKey,
        expected: {
          subject: user,
          workspace: "acme",
          other: "globex",
          role: manifest.ownerRole,
          permission: "invoice.read",
        },
        loggedOut,
      });
    };
    if (functional && ledger) await checkEffect(false);
    const snapshot = async () =>
      JSON.parse(
        await executeSQL(`SELECT json_build_object(
        'reads', coalesce(sum(calls) FILTER (WHERE query ~* '^\\s*SELECT'),0),
        'scans', coalesce(sum(calls) FILTER (WHERE query ILIKE '%FROM heimdall_managed.membership_candidates c JOIN%'),0))
        FROM pg_stat_statements WHERE toplevel AND dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND query !~* 'pg_stat_statements';`),
      );
    const adapterCost = {};
    const measured = async (name, operation) => {
      if (!measure) return operation();
      const before = await snapshot();
      const begin = performance.now();
      const response = await operation();
      const milliseconds = Math.round(performance.now() - begin);
      const after = await snapshot();
      adapterCost[name] = {
        milliseconds,
        primarySelects: after.reads - before.reads,
        candidateScanStatements: after.scans - before.scans,
      };
      assert(adapterCost[name].primarySelects > 0);
      return response;
    };
    const page = await measured("discoveryTwoCandidates", () =>
      request("/workspaces", { headers }),
    );
    assert.equal(page.status, 200);
    assert.deepEqual((await page.json()).items, [{ id: "acme", name: "Acme" }]);
    for (const [workspace, roles] of [
      ["acme", [manifest.ownerRole]],
      ["globex", []],
    ]) {
      const response = await request(`/workspaces/${workspace}/roles`, { headers });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { roles });
    }
    const collection = ledger ? "invoices" : "tickets";
    const allowed = await measured("scopedRead", () =>
      request(`/workspaces/acme/${collection}`, { headers }),
    );
    const readFailure = allowed.ok ? "" : (await allowed.json().catch(() => ({}))).code;
    assert.equal(allowed.status, 200, `Reference ${schema} scoped read failed: ${readFailure}`);
    assert.deepEqual(
      await allowed.json(),
      ledger
        ? { invoices: [{ invoice_id: "acme-invoice", total_cents: 500 }] }
        : { tickets: [{ ticket_id: "acme-ticket", summary: "Acme ticket" }] },
    );
    const denied = await request(`/workspaces/globex/${collection}`, { headers });
    assert.equal(denied.status, 403);
    await denied.body?.cancel();
    if (measure) {
      const sparseIds = "workspace_id LIKE 'measurement-%'";
      await executeSQL(`BEGIN;
        INSERT INTO heimdall_managed.workspaces
          (product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at)
        SELECT '${schema}','verification','measurement-'||i,'Measurement','active',false,1,1
          FROM generate_series(1,20) i;
        INSERT INTO heimdall_managed.membership_candidates
          (product_id,environment,workspace_id,identity_hash,principal,observed_at)
        SELECT '${schema}','verification',workspace_id,sha256(convert_to('${principal}','UTF8')),'${principal}',1
          FROM heimdall_managed.workspaces WHERE product_id='${schema}' AND environment='verification' AND ${sparseIds};
        COMMIT;`);
      try {
        const sparse = await measured("discoveryTwentyTwoCandidates", () =>
          request("/workspaces", { headers }),
        );
        assert.equal(
          sparse.status,
          200,
          "Sparse discovery: " + (sparse.ok ? "" : (await sparse.json()).code),
        );
        assert.deepEqual((await sparse.json()).items, [{ id: "acme", name: "Acme" }]);
        assert(
          adapterCost.discoveryTwentyTwoCandidates.candidateScanStatements >
            adapterCost.discoveryTwoCandidates.candidateScanStatements,
        );
      } finally {
        await executeSQL(`BEGIN;
          DELETE FROM heimdall_managed.membership_candidates WHERE product_id='${schema}' AND environment='verification' AND ${sparseIds};
          DELETE FROM heimdall_managed.workspaces WHERE product_id='${schema}' AND environment='verification' AND ${sparseIds};
          COMMIT;`);
      }
    }
    if (existing) {
      assert((await readMemberRelations(user, "closed")).includes("member"));
      const inactive = await request(`/workspaces/closed/${collection}`, { headers });
      assert.equal(inactive.status, 403);
      await inactive.body?.cancel();
      await executeSQL(`UPDATE ${schema}.workspaces SET active=false WHERE id='acme';`);
      try {
        const disabled = await request("/workspaces", { headers });
        assert.equal(disabled.status, 200);
        assert.deepEqual((await disabled.json()).items, []);
        const direct = await request(`/workspaces/acme/${collection}`, { headers });
        assert.equal(direct.status, 403);
        await direct.body?.cancel();
        assert((await readMemberRelations(user, "acme")).includes("member"));
      } finally {
        await executeSQL(`UPDATE ${schema}.workspaces SET active=true WHERE id='acme';`);
      }
      await stop();
      start();
      await waitForDeployment(runId);
      const resumed = await request("/workspaces", { headers });
      assert.equal(resumed.status, 200);
      assert.deepEqual((await resumed.json()).items, [{ id: "acme", name: "Acme" }]);
      const write = (workspace, id) =>
        request(
          `/workspaces/${workspace}/${collection}/${id}/${ledger ? "approve" : "assign-to-me"}`,
          {
            method: "POST",
            headers: { cookie, origin },
          },
        );
      assert.equal((await write("acme", ledger ? "acme-invoice" : "acme-ticket")).status, 204);
      const deniedWrite = await write("globex", ledger ? "globex-invoice" : "globex-ticket");
      assert.equal(deniedWrite.status, 403);
      await deniedWrite.body?.cancel();
      const create = await request("/workspaces", { method: "POST", headers: { cookie, origin } });
      assert.equal(create.status, ledger ? 404 : 405);
      await create.body?.cancel();
      assert.equal(
        (await request("/auth/logout", { method: "POST", headers: { cookie, origin } })).status,
        204,
      );
      const replay = await request("/workspaces", { headers });
      assert.equal(replay.status, 401);
      await replay.body?.cancel();
      return {
        product: schema,
        scopedRead: 200,
        existingWorkspaces: {
          discovered: ["acme"],
          nonMember: 403,
          inactive: 403,
          persistedAcrossRestart: true,
          scopedWrite: 204,
          nonMemberWrite: 403,
          managedCreate: create.status,
          afterLogout: 401,
        },
      };
    }
    const input = { name: "Onboarded " + schema };
    const mutation = {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json", "idempotency-key": runId },
      body: JSON.stringify(input),
    };
    const csrf = await request("/workspaces", {
      ...mutation,
      headers: { ...mutation.headers, origin: "https://unrelated.example" },
    });
    assert.equal(csrf.status, 403);
    await csrf.body?.cancel();
    const anonymous = await request("/workspaces", {
      ...mutation,
      headers: { ...mutation.headers, cookie: "" },
    });
    assert.equal(anonymous.status, 401);
    await anonymous.body?.cancel();
    const injected = await request("/workspaces", {
      ...mutation,
      body: JSON.stringify({ ...input, owner: user }),
    });
    assert.equal(injected.status, 400);
    await injected.body?.cancel();
    if (otherWorkspace) {
      const foreignStatus = await request("/workspace-operations/" + otherWorkspace.operationId, {
        headers,
      });
      assert.equal(foreignStatus.status, 404);
      await foreignStatus.body?.cancel();
      const foreignRoles = await request(`/workspaces/${otherWorkspace.workspaceId}/roles`, {
        headers,
      });
      assert.equal(foreignRoles.status, 200);
      assert.deepEqual(await foreignRoles.json(), { roles: [] });
    }
    const businessWrite =
      !scim &&
      process.env.HEIMDALL_PROBE_PRODUCT_SIEM !== "1" &&
      process.env.HEIMDALL_PROBE_BUSINESS_WRITE === "1";
    const action = ledger ? "approve" : "assign-to-me";
    const businessId = ledger ? "invoice" : "ticket";
    const businessTable = ledger ? "ledger.invoices" : "support.tickets";
    const resultColumn = ledger ? "approved_by" : "assigned_to";
    const writeResource = (workspace, id, session = cookie, source = origin) =>
      request(`/workspaces/${workspace}/${collection}/${id}/${action}`, {
        method: "POST",
        headers: { cookie: session, origin: source },
      });
    const created = await measured("createWorkspace", () => request("/workspaces", mutation));
    assert.equal(created.status, 200, `Reference ${schema} create returned ${created.status}`);
    const workspace = await created.json();
    assert.equal(workspace.status, "active");
    for (const id of [workspace.workspaceId, workspace.operationId])
      assert.match(id, /^[A-Za-z0-9_-]{1,128}$/);
    const duplicate = await request("/workspaces", mutation);
    assert.equal(duplicate.status, 200);
    assert.deepEqual(await duplicate.json(), workspace);
    const conflict = await request("/workspaces", {
      ...mutation,
      body: JSON.stringify({ name: "Changed" }),
    });
    assert.equal(conflict.status, 409);
    await conflict.body?.cancel();
    const operationPath = "/workspace-operations/" + workspace.operationId;
    for (const method of ["GET", "POST"]) {
      const response = await request(operationPath, { method, headers: { cookie, origin } });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), workspace);
    }
    const discovered = await request("/workspaces", { headers });
    assert.equal(discovered.status, 200);
    assert.deepEqual((await discovered.json()).items, [
      { id: "acme", name: "Acme" },
      { id: workspace.workspaceId, name: input.name },
    ]);
    const owner = await request(`/workspaces/${workspace.workspaceId}/roles`, { headers });
    assert.equal(owner.status, 200);
    assert.deepEqual(await owner.json(), { roles: [manifest.ownerRole] });
    const owned = await request(`/workspaces/${workspace.workspaceId}/${collection}`, { headers });
    assert.equal(owned.status, 200);
    assert.deepEqual(await owned.json(), { [collection]: [] });
    const recipientCookie = await signIn(true);
    const memberPath = `/workspaces/${workspace.workspaceId}/members/`;
    const initialRole = ledger ? "viewer" : "reader";
    const replacementRole = ledger ? "approver" : "agent";
    const memberRequest = (action, subject, key, roles, sessionCookie = cookie, source = origin) =>
      request(memberPath + action, {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          origin: source,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify({ subject, ...(roles ? { roles } : {}) }),
      });
    const add = () => memberRequest("add", recipient, runId, [initialRole]);
    const rolesPath = `/workspaces/${workspace.workspaceId}/roles`;
    const resourcePath = `/workspaces/${workspace.workspaceId}/${collection}`;
    const recipientHeaders = { cookie: recipientCookie };
    const browserPath = resourcePath + "/release-resource/" + action;
    const resourceVersion = async () => {
      const value = await executeSQL(`SELECT xmin::text FROM ${businessTable}
        WHERE workspace_id='${workspace.workspaceId}' AND ${businessId}_id='release-resource';`);
      assert.match(value, /^\d+$/, "Missing or ambiguous resource version");
      return value;
    };
    const expectDenied = async (response, status) => {
      assert.equal(response.status, status);
      await response.body?.cancel();
    };
    await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 403);
    let namedTenants;
    if (grantNamedMembership) {
      const discover = async () => {
        const response = await request("/workspaces", { headers: recipientHeaders });
        assert.equal(response.status, 200);
        return (await response.json()).items.map(({ id }) => id);
      };
      assert.deepEqual(await discover(), []);
      for (const workspaceId of ["acme", "globex"]) {
        assert.deepEqual(await readMemberRelations(recipient, workspaceId), []);
        await expectDenied(
          await request(`/workspaces/${workspaceId}/${collection}`, { headers: recipientHeaders }),
          403,
        );
      }
      namedTenants = {};
      for (const [workspaceId, role] of [
        ["acme", replacementRole],
        ["globex", initialRole],
      ]) {
        if (workspaceId === "globex") {
          assert.deepEqual(await discover(), ["acme"]);
          await expectDenied(
            await request(`/workspaces/globex/${collection}`, { headers: recipientHeaders }),
            403,
          );
        }
        await grantNamedMembership(workspaceId, role);
        const identity =
          "user:" + Buffer.from(JSON.stringify([config.issuer, recipient])).toString("base64url");
        await executeSQL(`INSERT INTO heimdall_managed.membership_candidates
          (product_id,environment,workspace_id,identity_hash,principal,observed_at)
          VALUES ('${schema}','verification','${workspaceId}',
            sha256(convert_to('${identity}','UTF8')),'${identity}',1);`);
        const response = await request(`/workspaces/${workspaceId}/roles`, {
          headers: recipientHeaders,
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { roles: [role] });
        const resource = await request(`/workspaces/${workspaceId}/${collection}`, {
          headers: recipientHeaders,
        });
        assert.equal(resource.status, 200);
        const rows = (await resource.json())[collection];
        const id = `${workspaceId}-${businessId}`;
        assert.deepEqual(
          rows.map((row) => row[businessId + "_id"]),
          [id],
        );
        namedTenants[workspaceId] = { role, scopedRead: resource.status, resourceId: id };
      }
      assert.deepEqual((await discover()).sort(), ["acme", "globex"]);
      await expectDenied(
        await writeResource("globex", `globex-${businessId}`, recipientCookie),
        403,
      );
      assert.match(runId, /^[a-f0-9-]+$/);
      assert.match(recipient, /^[0-9]+$/);
      const writableId = "role-matrix-" + runId;
      await executeSQL(
        ledger
          ? `INSERT INTO ledger.invoices(workspace_id,invoice_id,total_cents)
             VALUES ('acme','${writableId}',125);`
          : `INSERT INTO support.tickets(workspace_id,ticket_id,summary)
             VALUES ('acme','${writableId}','Role matrix');`,
      );
      const row = `WHERE workspace_id='acme' AND ${businessId}_id='${writableId}'`;
      try {
        const response = await writeResource("acme", writableId, recipientCookie);
        const failure = response.ok ? "" : (await response.json().catch(() => ({}))).code;
        assert.equal(response.status, 204, `${schema} Acme mutation failed: ${failure}`);
        assert.equal(
          await executeSQL(`SELECT ${resultColumn} FROM ${businessTable} ${row};`),
          recipient,
        );
      } finally {
        await executeSQL(`DELETE FROM ${businessTable} ${row};`);
      }
    }
    await expectDenied(
      await memberRequest(
        "add",
        recipient,
        runId,
        [initialRole],
        cookie,
        "https://unrelated.example",
      ),
      403,
    );
    await expectDenied(
      await memberRequest("add", recipient, runId, [initialRole], recipientCookie),
      403,
    );
    if (businessWrite) {
      assert.match(recipient, /^[0-9]+$/);
      await expectDenied(await writeResource("acme", `globex-${businessId}`), 404);
      assert.equal(
        await executeSQL(`SELECT count(*) FROM ${businessTable}
        WHERE workspace_id='globex' AND ${businessId}_id='globex-${businessId}' AND ${resultColumn} IS NULL;`),
        "1",
      );
      await expectDenied(
        await writeResource(
          workspace.workspaceId,
          "release-resource",
          cookie,
          "https://unrelated.example",
        ),
        403,
      );
      await executeSQL(
        ledger
          ? `INSERT INTO ledger.invoices(workspace_id,invoice_id,total_cents) VALUES ('${workspace.workspaceId}','release-resource',125);`
          : `INSERT INTO support.tickets(workspace_id,ticket_id,summary) VALUES ('${workspace.workspaceId}','release-resource','Release resource');`,
      );
      if (functional) {
        const { openRecipient } = await import("../functional/browser.mjs");
        browser = await openRecipient({ origin, issuer: config.issuer, authorize });
        await browser.read(
          `/workspaces/globex/${collection}`,
          collection,
          businessId + "_id",
          "globex-" + businessId,
        );
        const before = await resourceVersion();
        await browser.write(browserPath, 403);
        assert.equal(await resourceVersion(), before, "Pre-grant browser write changed the row");
      }
    }
    const gateScope = `product_id='${schema}' AND environment='verification' AND workspace_id='${workspace.workspaceId}'`;
    const gateCount = measure
      ? Number(
          await executeSQL(`SELECT count(*) FROM public.probe_workspace_gates WHERE ${gateScope};`),
        )
      : 0;
    const added = await measured("addMember", add);
    assert.equal(added.status, 200, `Reference ${schema} member add returned ${added.status}`);
    const grant = await added.json();
    assert.equal(grant.status, "confirmed");
    if (measure) {
      const durations = JSON.parse(
        await executeSQL(`SELECT json_agg(ms) FROM (
        SELECT extract(epoch FROM at - lag(at) OVER (ORDER BY at)) * 1000 AS ms, blocked
        FROM (SELECT at, blocked FROM public.probe_workspace_gates WHERE ${gateScope}
          ORDER BY at OFFSET ${gateCount}) new_transitions
      ) transitions WHERE NOT blocked AND ms IS NOT NULL;`),
      );
      assert.equal(durations.length, 1);
      adapterCost.addMember.gateTransitionMilliseconds = Math.round(durations[0]);
      assert(adapterCost.addMember.gateTransitionMilliseconds >= 0);
    }
    let candidateCookie, originalAudit;
    const auditDigest = (operationId) => {
      assert.match(operationId, /^[A-Za-z0-9_-]{1,128}$/);
      return executeSQL(`SELECT encode(sha256(convert_to(string_agg(
        event_id || ':' || encode(payload_digest,'hex'), ',' ORDER BY event_id), 'UTF8')), 'hex')
        FROM heimdall.audit_events WHERE product_id='${schema}' AND environment='verification'
          AND convert_from(decode(translate(event->>'payload','-_','+/') ||
             repeat('=',(4-length(event->>'payload')%4)%4),'base64'),'UTF8')::jsonb
             ->>'operationId' = '${operationId}';`);
    };
    if (previousEntry) {
      originalAudit = await auditDigest(workspace.operationId);
      assert.match(originalAudit, /^[0-9a-f]{64}$/);
      const firstPage = await request("/workspaces?limit=1", { headers });
      assert.equal(firstPage.status, 200);
      const { nextCursor } = await firstPage.json();
      assert(nextCursor);
      await stop();
      start();
      await waitForDeployment(runId);
      const roles = await request(rolesPath, { headers: recipientHeaders });
      assert.equal(roles.status, 200);
      assert.deepEqual(await roles.json(), { roles: [initialRole] });
      const discovered = await request("/workspaces", { headers: recipientHeaders });
      assert.equal(discovered.status, 200);
      assert((await discovered.json()).items.some(({ id }) => id === workspace.workspaceId));
      const continued = await request("/workspaces?cursor=" + encodeURIComponent(nextCursor), {
        headers,
      });
      assert.equal(continued.status, 200);
      assert.deepEqual(
        (await continued.json()).items.map(({ id }) => id),
        [workspace.workspaceId],
      );
      assert.equal(await auditDigest(workspace.operationId), originalAudit);
      candidateCookie = await signIn(true);
    }
    if (restoreIdentity) {
      await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 200);
      return await verifyRestoredReference({
        config,
        db,
        variables,
        request,
        signIn,
        recipientCookie,
        recipient,
        workspace: workspace.workspaceId,
        resource: resourcePath,
        readMemberRelations,
        commands: {
          audit: ledger
            ? [process.execPath, join(dirname(ledgerEntry), "audit-job.mjs")]
            : [process.env.HEIMDALL_REFERENCE_SUPPORT_BINARY, "audit-job"],
        },
        stop,
        async restart(overrides) {
          await stop();
          start(overrides);
          await waitForDeployment(runId);
        },
        restoreProvider: {
          ...restoreIdentity,
          async revoke() {
            const response = await memberRequest("remove", recipient, runId);
            assert.equal(response.status, 200);
            const removal = await response.json();
            assert.equal(removal.status, "confirmed");
            return removal.operationId;
          },
        },
      });
    }
    if (process.env.HEIMDALL_PROBE_PRODUCT_SIEM === "1") {
      const response = await request(resourcePath, { headers: recipientHeaders });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { [collection]: [] });
      return {
        product: schema,
        scopedRead: 200,
        onboarding: { workspaceId: workspace.workspaceId },
        administration: { grant },
        auditActor: user,
        auditRecipient: recipient,
      };
    }
    const repeated = await add();
    assert.equal(repeated.status, 200);
    assert.deepEqual(await repeated.json(), grant);
    await expectDenied(await memberRequest("add", recipient, runId, [replacementRole]), 409);
    assert.deepEqual(await (await request(rolesPath, { headers: recipientHeaders })).json(), {
      roles: [initialRole],
    });
    if (businessWrite) {
      await expectDenied(
        await writeResource(workspace.workspaceId, "release-resource", recipientCookie),
        403,
      );
    }
    if (scim) {
      assert(!remote, "SCIM browser probe requires a disposable local product database");
      await expectDenied(
        await memberRequest("assign-roles", recipient, runId, [replacementRole]),
        200,
      );
      await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 200);
      const readRelations = () => readMemberRelations(recipient, workspace.workspaceId);
      const originalTuples = await readRelations();
      assert.deepEqual(originalTuples, ["member", roleAssignments[replacementRole].assignment]);
      const command = ledger
        ? [
            "pnpm",
            "--filter",
            "@techsavvyash/heimdall-sdk",
            "exec",
            "vitest",
            "run",
            "test/live-scim-worker.test.ts",
          ]
        : ["go", "test", "-v", "-race", "-count=1", "./postgres", "-run", "^TestLiveSCIMWorker$"];
      const { issuer, organizationId, token } = scim;
      function runDirectoryJob() {
        const args = ledger
          ? [process.execPath, join(dirname(ledgerEntry), "directory-job.mjs")]
          : [process.env.HEIMDALL_REFERENCE_SUPPORT_BINARY, "directory-job"];
        const job = spawnSync(args[0], args.slice(1), {
          env: {
            ...process.env,
            ...variables,
            HEIMDALL_DIRECTORY_ORGANIZATION: organizationId,
            HEIMDALL_DIRECTORY_READER_TOKEN: token,
            HEIMDALL_DIRECTORY_OPERATOR_TOKEN: exportToken,
            HEIMDALL_DIRECTORY_WORKSPACES: JSON.stringify([workspace.workspaceId]),
          },
          encoding: "utf8",
          timeout: 50000,
        });
        const [, code, stage] =
          /"directoryJob":"([a-z_]+)","stage":"([a-z_]+)"/.exec(job.stderr ?? "") ?? [];
        assert.equal(
          job.status,
          0,
          `Live SCIM ${schema} directory job failed: ${code ?? "process"} (${stage ?? "unknown stage"})`,
        );
        return Object.assign(
          {},
          ...job.stdout
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        );
      }
      assert(/^[0-9]+$/.test(recipient));
      const readDirectoryRevision = () =>
        executeSQL(`SELECT revision::text || ':' || completed::text FROM heimdall_directory.deactivations
          WHERE product_id='${schema}' AND environment='verification' AND subject='${recipient}'`);
      function runWorker(stage, revision) {
        const worker = spawnSync(command[0], command.slice(1), {
          cwd: new URL(ledger ? "../../" : "../../sdk/go/", import.meta.url),
          env: {
            ...process.env,
            HEIMDALL_TEST_DIRECTORY_DB: runtimeDB,
            HEIMDALL_TEST_LIVE_SCIM: JSON.stringify({
              issuer,
              organizationId,
              token,
              subject: recipient,
              stage,
              revision,
              workspaceId: workspace.workspaceId,
              approvedRole: initialRole,
              config,
              manifest,
              operatorToken: exportToken,
              clientSecret,
              openfgaKey: variables.HEIMDALL_OPENFGA_KEY,
              ...(trace ? { auditSinks: ["siem"] } : {}),
            }),
          },
          encoding: "utf8",
          timeout: 45000,
        });
        const step = /SCIM_STEP ([a-z-]+)/g;
        const last = [...(worker.stdout + worker.stderr).matchAll(step)].at(-1)?.[1];
        assert.equal(
          worker.status,
          0,
          `Live SCIM ${schema} ${stage} failed at ${last ?? "startup"}`,
        );
        return worker.stdout + worker.stderr;
      }
      const readRevision = (output) => {
        const revision = /SCIM_REVISION ([1-9][0-9]*)/.exec(output)?.[1];
        assert(revision, "Live SCIM worker did not report a revision");
        return revision;
      };
      const trace = process.env.HEIMDALL_PROBE_SCIM_SIEM === "1";
      let deniedInMs, scheduledCleanupInMs, revision, failedRevision, scheduledJob, denialAt;
      const assertStillDeniedWithGrants = async () => {
        await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 401);
        assert.deepEqual(await readRelations(), originalTuples);
      };
      await scim.join(schema, {
        async seedDirectoryJob() {
          const result = runDirectoryJob();
          assert.equal(result.discovered, 1);
          assert.equal(result.observed, 1);
          assert.equal(result.sessionsInvalidated, 0);
          assert.equal(result.cleaned, 0);
          await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 200);
        },
        async assertObservationMissing() {
          assert.equal(await readDirectoryRevision(), "");
        },
        async assertMissedObservationDenial(started) {
          await assertStillDeniedWithGrants();
          deniedInMs = Math.round(performance.now() - started);
        },
        async finishDirectoryJob(started) {
          const result = runDirectoryJob();
          assert.equal(result.observed, 1);
          assert.equal(result.cleaned, 1);
          if (ledger) assert.equal(result.sessionsInvalidated, 1);
          const match = /^([1-9][0-9]*):true$/.exec(await readDirectoryRevision());
          assert(match, "Directory job did not complete cleanup");
          revision = match[1];
          await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 401);
          scheduledCleanupInMs = Math.round(performance.now() - started);
          if (ledger) {
            assert(scheduledCleanupInMs < 60000);
            deniedInMs = scheduledCleanupInMs;
          }
          assert.deepEqual(await readRelations(), []);
          assert.equal(runDirectoryJob().cleaned, 0);
          scheduledJob = true;
        },
        async observeDisable(started) {
          runWorker("browser");
          await assertStillDeniedWithGrants();
          if (trace) {
            denialAt = await executeSQL(`
              SELECT d.observed_at FROM heimdall_directory.deactivations d
              JOIN heimdall.identity_denials n USING (product_id, environment, identity_hash)
              WHERE d.product_id='${schema}' AND d.environment='verification'
              AND d.subject='${recipient}' AND d.reason='inactive' AND n.reason='inactive' AND NOT d.completed
            `);
            assert.match(denialAt, /^[0-9]+$/);
          }
          deniedInMs = Math.round(performance.now() - started);
          assert(deniedInMs < 60000);
        },
        async withCleanupOutage(whileBlocked) {
          await executeSQL(`
            CREATE FUNCTION public.fail_support_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'injected directory cleanup outage' USING ERRCODE = '57P01'; END;
            $$;
            CREATE TRIGGER fail_support_cleanup BEFORE UPDATE OF cleanup_plan
            ON heimdall_directory.deactivations FOR EACH ROW
            WHEN (NEW.product_id = 'support' AND NEW.environment = 'verification')
            EXECUTE FUNCTION public.fail_support_cleanup();
          `);
          try {
            failedRevision = readRevision(runWorker("cleanup-blocked"));
            await whileBlocked();
          } finally {
            await executeSQL(`
              DROP TRIGGER fail_support_cleanup ON heimdall_directory.deactivations;
              DROP FUNCTION public.fail_support_cleanup();
            `);
          }
        },
        assertStillDeniedWithGrants,
        async confirmCleanup() {
          revision = readRevision(runWorker("cleanup"));
          if (failedRevision) assert.equal(revision, failedRevision);
          runWorker("cleanup-replay", revision);
          assert.deepEqual(await readRelations(), []);
          await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 401);
        },
      });
      await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 401);
      runWorker("reenroll", revision);
      assert.deepEqual(await readRelations(), ["member", roleAssignments[initialRole].assignment]);
      const freshHeaders = { cookie: await signIn(true) };
      await expectDenied(await request(resourcePath, { headers: freshHeaders }), 200);
      assert.deepEqual(await (await request(rolesPath, { headers: freshHeaders })).json(), {
        roles: [initialRole],
      });
      await expectDenied(
        await request(`/workspaces/acme/${collection}`, { headers: freshHeaders }),
        403,
      );
      await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 401);
      await scim.replay(schema, async () => {
        runWorker("stale-reactivation", revision);
        await expectDenied(await request(resourcePath, { headers: freshHeaders }), 401);
        assert.deepEqual(await readRelations(), [
          "member",
          roleAssignments[initialRole].assignment,
        ]);
        const next = readRevision(runWorker("cleanup"));
        assert(BigInt(next) > BigInt(revision));
        assert.deepEqual(await readRelations(), []);
        runWorker("cleanup-replay", next);
        await expectDenied(await request(resourcePath, { headers: freshHeaders }), 401);
      });
      return {
        product: schema,
        scopedRead: 200,
        scimBrowser: {
          workspaceId: workspace.workspaceId,
          deniedInMs,
          disabledSession: 401,
          sharedProviderDisable: true,
          deniedWithTuplesPresent: !scheduledJob || !ledger,
          cleanupAcknowledged: true,
          cleanupReplayConfirmed: true,
          ...(scheduledJob
            ? { scheduledJob: true, scheduledCleanupInMs, missedObservationDenied: !ledger }
            : {}),
          ...(failedRevision
            ? { cleanupResumedSameRevision: true, deniedDuringCleanupOutage: true }
            : {}),
          removedTuples: originalTuples,
          releasedAfterApprovedEnrollment: true,
          approvedRole: initialRole,
          originalCookieAfterRelease: 401,
          freshCookie: 200,
          freshCookieOtherWorkspace: 403,
          staleReactivationRejected: true,
          secondCleanupConfirmed: true,
          ...(trace ? { trace: { revision, denialAt, actor: principal, subject: recipient } } : {}),
        },
      };
    }
    const changed = await memberRequest("assign-roles", recipient, runId, [replacementRole]);
    assert.equal(changed.status, 200);
    const assignment = await changed.json();
    if (businessWrite) {
      const writePermission = ledger ? "invoice.approve" : "ticket.assign";
      await executeSQL(`CREATE FUNCTION ${schema}.probe_reject_business_audit() RETURNS trigger
        LANGUAGE plpgsql AS $body$ BEGIN
          IF NEW.product_id='${schema}' AND NEW.environment='verification' THEN
            IF convert_from(decode(translate(NEW.event->>'payload','-_','+/') ||
                 repeat('=',(4-length(NEW.event->>'payload')%4)%4),'base64'),'UTF8')::jsonb
                 @> '{"tenantId":"${workspace.workspaceId}","permission":"${writePermission}"}'::jsonb
            THEN RAISE EXCEPTION 'Injected decision audit failure'; END IF;
          END IF;
          RETURN NEW;
        END $body$;
        CREATE TRIGGER probe_reject_business_audit_${schema} BEFORE INSERT ON heimdall.audit_events
          FOR EACH ROW EXECUTE FUNCTION ${schema}.probe_reject_business_audit();`);
      try {
        const denied = await writeResource(
          workspace.workspaceId,
          "release-resource",
          recipientCookie,
        );
        assert.equal(denied.status, 503);
        assert.equal((await denied.json()).code, "audit_unavailable");
        assert.equal(
          await executeSQL(`SELECT count(*) FROM ${businessTable}
          WHERE workspace_id='${workspace.workspaceId}' AND ${businessId}_id='release-resource'
          AND ${resultColumn} IS NULL;`),
          "1",
        );
      } finally {
        await executeSQL(`DROP TRIGGER probe_reject_business_audit_${schema} ON heimdall.audit_events;
          DROP FUNCTION ${schema}.probe_reject_business_audit();`);
      }
      if (browser) {
        const before = await resourceVersion();
        await browser.write(browserPath, 204);
        assert.notEqual(
          await resourceVersion(),
          before,
          "Successful browser write left row unchanged",
        );
        assert.equal(
          await executeSQL(`SELECT ${resultColumn} FROM ${businessTable}
            WHERE workspace_id='${workspace.workspaceId}' AND ${businessId}_id='release-resource';`),
          recipient,
          "Successful browser write assigned the wrong identity",
        );
      } else
        await expectDenied(
          await writeResource(workspace.workspaceId, "release-resource", recipientCookie),
          204,
        );
      await expectDenied(
        await writeResource(workspace.workspaceId, "release-resource", recipientCookie),
        204,
      );
      if (!ledger)
        await expectDenied(
          await writeResource(workspace.workspaceId, "release-resource", cookie),
          409,
        );
      assert.equal(
        await executeSQL(`SELECT ${resultColumn} FROM ${businessTable}
        WHERE workspace_id='${workspace.workspaceId}' AND ${businessId}_id='release-resource';`),
        recipient,
      );
    }
    assert.deepEqual(await (await request(rolesPath, { headers: recipientHeaders })).json(), {
      roles: [replacementRole],
    });
    const remove = () => memberRequest("remove", recipient, runId);
    let removed, revocationRace;
    if (businessWrite && process.env.HEIMDALL_PROBE_REVOCATION_RACE === "1") {
      assert(!remote, "The revocation barrier requires disposable PostgreSQL");
      assert.match(recipient, /^[0-9]+$/);
      const { Pool } = createRequire(
        new URL("../../examples/ledger/package.json", import.meta.url),
      )("pg");
      const pool = new Pool({ connectionString: db, statement_timeout: 5000 });
      const lock = await pool.connect();
      const row = `WHERE workspace_id='${workspace.workspaceId}' AND ${businessId}_id='revocation-race'`;
      const decisionOutcomes = async () =>
        (
          await pool.query(
            `SELECT d.decision_id, terminal.event->>'payload' AS payload,
                    requested.event->>'payload' AS request
             FROM heimdall.audit_decisions d
             JOIN heimdall.audit_events terminal
               ON (terminal.product_id,terminal.environment,terminal.event_id)=
                  (d.product_id,d.environment,d.terminal_event_id)
             JOIN heimdall.audit_events requested
               ON (requested.product_id,requested.environment,requested.event_id)=
                  (d.product_id,d.environment,d.request_event_id)
             WHERE d.product_id=$1 AND d.environment='verification' AND d.resolution='completed'`,
            [schema],
          )
        ).rows.flatMap(({ decision_id, payload, request }) => {
          const event = JSON.parse(Buffer.from(payload, "base64url"));
          const permission = ledger ? "invoice.approve" : "ticket.assign";
          if (
            event.tenantId !== workspace.workspaceId ||
            event.permission !== permission ||
            event.actor?.subject !== recipient
          )
            return [];
          const start = JSON.parse(Buffer.from(request, "base64url"));
          assert.equal(start.outcome, "requested");
          assert.equal(start.decisionId, decision_id);
          assert.equal(event.decisionId, decision_id);
          for (const key of ["actor", "tenantId", "permission"])
            assert.deepEqual(event[key], start[key]);
          return [{ id: decision_id, outcome: event.outcome }];
        });
      let writing;
      try {
        await executeSQL(
          ledger
            ? `INSERT INTO ledger.invoices(workspace_id,invoice_id,total_cents)
               VALUES ('${workspace.workspaceId}','revocation-race',125);`
            : `INSERT INTO support.tickets(workspace_id,ticket_id,summary)
               VALUES ('${workspace.workspaceId}','revocation-race','Revocation race');`,
        );
        const baseline = new Set((await decisionOutcomes()).map(({ id }) => id));
        const observed = async () =>
          (await decisionOutcomes()).filter(({ id }) => !baseline.has(id));
        await lock.query("BEGIN");
        const {
          rows: [{ pid }],
        } = await lock.query("SELECT pg_backend_pid() AS pid");
        await lock.query(`SELECT 1 FROM ${businessTable} ${row} FOR UPDATE`);
        writing = writeResource(workspace.workspaceId, "revocation-race", recipientCookie);
        void writing.catch(() => {});
        const deadline = Date.now() + 3500;
        while (true) {
          const { rowCount } = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE query LIKE $1 AND $2 = ANY(pg_blocking_pids(pid))",
            [`UPDATE ${businessTable}%`, pid],
          );
          if (rowCount === 1) break;
          assert(Date.now() < deadline, "Authorized business write did not reach the row lock");
          await delay(15);
        }
        const [allowed, ...extra] = await observed();
        assert.equal(extra.length, 0);
        assert.equal(allowed?.outcome, "allow");
        const beforeRemoval = browser && (await resourceVersion());
        removed = await remove();
        assert.equal(removed.status, 200);
        assert.equal((await removed.clone().json()).status, "confirmed");
        // Make the very next request with the same browser session, without
        // waiting for another writer or polling for graph convergence.
        if (browser) {
          await browser.write(browserPath, 403);
          await browser.read(
            `/workspaces/globex/${collection}`,
            collection,
            businessId + "_id",
            "globex-" + businessId,
          );
        }
        assert.deepEqual(await readMemberRelations(recipient, workspace.workspaceId), []);
        await lock.query("COMMIT");
        await expectDenied(await writing, 204);
        if (browser) {
          assert.equal(
            await resourceVersion(),
            beforeRemoval,
            "Denied browser write changed the row",
          );
        } else {
          await expectDenied(
            await writeResource(workspace.workspaceId, "revocation-race", recipientCookie),
            403,
          );
        }
        const after = await observed();
        assert.deepEqual(after.map(({ outcome }) => outcome).sort(), ["allow", "deny"]);
        assert(after.some(({ id, outcome }) => id === allowed.id && outcome === "allow"));
        const {
          rows: [businessRow],
        } = await pool.query(`SELECT ${resultColumn} AS subject FROM ${businessTable} ${row}`);
        assert.equal(businessRow?.subject, recipient);
        revocationRace = { previouslyAuthorized: 204, newDecision: 403, audit: ["allow", "deny"] };
      } finally {
        try {
          await lock.query("ROLLBACK");
        } finally {
          lock.release();
          await writing?.catch(() => {});
          await pool.end();
        }
      }
    } else {
      removed = await remove();
    }
    assert.equal(removed.status, 200);
    const removal = await removed.json();
    await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 403);
    const invite = (sessionCookie) =>
      request(`/workspaces/${workspace.workspaceId}/invitations`, {
        method: "POST",
        headers: { cookie: sessionCookie, origin, "content-type": "application/json" },
        body: JSON.stringify({ subject: recipient, roles: [initialRole] }),
      });
    await expectDenied(await invite(recipientCookie), 403);
    const issued = await invite(cookie);
    assert.equal(issued.status, 201);
    const invitation = await issued.json();
    assert.match(invitation.token, /^[a-f0-9]{64}$/);
    assert(Date.parse(invitation.expiresAt) > Date.now());
    const stale = await invite(cookie);
    assert.equal(stale.status, 201);
    const staleInvitation = await stale.json();
    const expiring = await invite(cookie);
    assert.equal(expiring.status, 201);
    const expired = await expiring.json();
    const expiredHash = createHash("sha256").update(expired.token).digest("hex");
    await executeSQL(`UPDATE ${schema}.invitations SET expires_at=now()-interval '1 second'
      WHERE environment='verification' AND token_hash='${expiredHash}';`);
    const accept = (sessionCookie, source = origin, token = invitation.token) =>
      request("/invitations/accept", {
        method: "POST",
        headers: { cookie: sessionCookie, origin: source, "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
    await expectDenied(await accept(cookie), 404);
    await expectDenied(await accept(recipientCookie, origin, expired.token), 404);
    await expectDenied(await accept(recipientCookie, "https://unrelated.example"), 403);
    const readded = await accept(recipientCookie);
    assert.equal(readded.status, 200);
    const regrant = await readded.json();
    assert.equal(regrant.status, "confirmed");
    const invitationReplay = await accept(recipientCookie);
    assert.equal(invitationReplay.status, 200);
    assert.deepEqual(await invitationReplay.json(), regrant);
    const transferred = await memberRequest("transfer-ownership", recipient, runId);
    assert.equal(transferred.status, 200);
    const transfer = await transferred.json();
    assert.equal(transfer.status, "confirmed");
    await expectDenied(await accept(recipientCookie, origin, staleInvitation.token), 403);
    assert.deepEqual(await (await request(rolesPath, { headers: recipientHeaders })).json(), {
      roles: [initialRole, manifest.ownerRole].sort(),
    });
    assert.deepEqual(await (await request(rolesPath, { headers })).json(), { roles: [] });
    await expectDenied(await request(resourcePath, { headers }), 403);
    const recipientResource = await request(resourcePath, { headers: recipientHeaders });
    assert.equal(recipientResource.status, 200);
    await recipientResource.body?.cancel();
    const setLifecycle = (action, sessionCookie, source = origin) =>
      request(`/workspaces/${workspace.workspaceId}/${action}`, {
        method: "POST",
        headers: { cookie: sessionCookie, origin: source },
      });
    const blocked = (value) =>
      executeSQL(`UPDATE heimdall_managed.workspaces SET mutation_blocked=${value}
      WHERE product_id='${schema}' AND environment='verification' AND workspace_id='${workspace.workspaceId}';`);
    assert.match(workspace.workspaceId, /^[a-z0-9-]+$/);
    await expectDenied(await setLifecycle("suspend", recipientCookie), 403);
    await expectDenied(await setLifecycle("suspend", cookie, "https://unrelated.example"), 403);
    await blocked(true);
    await expectDenied(await setLifecycle("suspend", cookie), 204);
    await expectDenied(await setLifecycle("resume", cookie), 409);
    if (businessWrite) {
      await expectDenied(
        await writeResource(workspace.workspaceId, "release-resource", recipientCookie),
        403,
      );
    }
    await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 403);
    assert.deepEqual(await (await request(rolesPath, { headers: recipientHeaders })).json(), {
      roles: [],
    });
    const suspendedList = await (
      await request("/workspaces", { headers: recipientHeaders })
    ).json();
    assert(!suspendedList.items.some(({ id }) => id === workspace.workspaceId));
    await blocked(false);
    assert.match(transfer.operationId, /^[a-z0-9-]+$/);
    const setTransferState = (state) =>
      executeSQL(`UPDATE heimdall_managed.operations SET state='${state}'
      WHERE product_id='${schema}' AND environment='verification' AND operation_id='${transfer.operationId}';`);
    await setTransferState("uncertain");
    try {
      await expectDenied(await setLifecycle("resume", cookie), 409);
    } finally {
      await setTransferState("completed");
    }
    await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 403);
    await expectDenied(await setLifecycle("resume", cookie), 204);
    await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 200);
    assert.deepEqual(await (await request(rolesPath, { headers: recipientHeaders })).json(), {
      roles: [initialRole, manifest.ownerRole].sort(),
    });
    let discoveryRebuild;
    const rebuildPort = process.env.HEIMDALL_DISCOVERY_REBUILD_RAILWAY_PORT;
    const rebuildDB = !remote || rebuildPort ? new URL(runtimeDB) : null;
    if (remote && rebuildDB) {
      rebuildDB.hostname = "127.0.0.1";
      rebuildDB.port = rebuildPort;
    }
    if (rebuildDB) {
      const { Pool } = createRequire(
        new URL("../../examples/ledger/package.json", import.meta.url),
      )("pg");
      const { rebuildDiscovery } = await import("../../sdk/typescript/dist/provisioning/index.js");
      const workspaceId = workspace.workspaceId;
      const object = "workspace:" + workspaceId;
      const principalFor = (subject) =>
        "user:" + Buffer.from(JSON.stringify([config.issuer, subject])).toString("base64url");
      const write = async (change) => {
        const response = await fetch(
          `${config.openfga.url}/stores/${config.openfga.storeId}/write`,
          {
            method: "POST",
            headers: {
              authorization: "Bearer " + variables.HEIMDALL_OPENFGA_KEY,
              "content-type": "application/json",
            },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({ authorization_model_id: config.openfga.modelId, ...change }),
          },
        );
        assert.equal(response.status, 200);
        await response.body?.cancel();
      };
      const addedMembers = Array.from({ length: 21 }, (_, i) => ({
        user: principalFor("repair-probe-" + i),
        relation: "member",
        object,
      }));
      await write({ writes: { tuple_keys: addedMembers } });
      const recipientPrincipal = principalFor(recipient);
      assert(/^[A-Za-z0-9:_-]+$/.test(recipientPrincipal));
      await executeSQL(`DELETE FROM heimdall_managed.membership_candidates WHERE product_id='${schema}'
        AND environment='verification' AND workspace_id='${workspaceId}' AND principal='${recipientPrincipal}';`);
      const pool = new Pool({ connectionString: rebuildDB.href });
      const options = {
        workspaceId,
        policyVersion: "reference-v1",
        auditSinks: previousEntry ? ["siem"] : [],
      };
      const page = async (language, checkpoint) => {
        if (language === "ts")
          return rebuildDiscovery(
            pool,
            JSON.stringify(config),
            JSON.stringify(manifest),
            { ...options, openfgaToken: variables.HEIMDALL_OPENFGA_KEY, checkpoint },
            AbortSignal.timeout(30000),
          );
        const { stdout } = await promisify(execFile)(
          "go",
          ["test", "./provisioning", "-run", "^TestDiscoveryRebuildProbe$", "-count=1", "-v"],
          {
            cwd: "sdk/go",
            timeout: 45000,
            env: {
              ...process.env,
              HEIMDALL_DISCOVERY_REBUILD_DATABASE: rebuildDB.href,
              HEIMDALL_DISCOVERY_REBUILD_INPUT: JSON.stringify({
                config,
                manifest,
                options: { ...options, checkpoint },
              }),
            },
          },
        );
        const failed = /^REBUILD_PROBE_ERROR ([a-z_]+)$/m.exec(stdout);
        if (failed) throw Object.assign(new Error(failed[1]), { code: failed[1] });
        return JSON.parse(/^REBUILD_PROBE (.+)$/m.exec(stdout)[1]);
      };
      try {
        await blocked(true);
        try {
          await assert.rejects(page(ledger ? "ts" : "go"), { code: "conflict" });
        } finally {
          await blocked(false);
        }
        const first = await page(ledger ? "ts" : "go");
        assert.equal(first.processed, 20);
        assert.equal(first.checkpoint.phase, "remote");
        const other = ledger ? "go" : "ts";
        await assert.rejects(page(other, { ...first.checkpoint, workspaceId: "globex" }), {
          code: "invalid_argument",
        });
        const second = await page(other, first.checkpoint);
        assert.equal(second.checkpoint.phase, "candidates");
        assert.equal(first.processed + second.processed, 23);
        const restored = await (await request("/workspaces", { headers: recipientHeaders })).json();
        assert(restored.items.some(({ id }) => id === workspaceId));
        // A direct deletion leaves a stale hint. Only the explicit check may remove it.
        await write({ deletes: { tuple_keys: [addedMembers[0]] } });
        const third = await page(ledger ? "ts" : "go", second.checkpoint);
        assert.equal(third.processed, 20);
        assert.equal(third.checkpoint.phase, "candidates");
        const fourth = await page(other, third.checkpoint);
        assert.equal(third.processed + fourth.processed, 23);
        assert.equal(fourth.checkpoint, null);
        const { rows } = await pool.query(
          "SELECT principal FROM heimdall_managed.membership_candidates WHERE product_id=$1 AND environment=$2 AND workspace_id=$3",
          [schema, "verification", workspaceId],
        );
        assert.equal(rows.length, 22);
        assert(!rows.some(({ principal }) => principal === addedMembers[0].user));
        assert(rows.some(({ principal }) => principal === recipientPrincipal));
        discoveryRebuild = { remoteMembers: 23, verifiedCandidates: 23, retainedCandidates: 22 };
      } finally {
        await pool.end();
      }
    }
    const reconcile = (sessionCookie) =>
      request("/workspace-operations/reconcile", {
        method: "POST",
        headers: { cookie: sessionCookie, origin },
      });
    await expectDenied(await reconcile(recipientCookie), 403);
    assert.match(workspace.operationId, /^[a-z0-9-]+$/);
    // Recreate the local state after provider confirmation and before activation.
    await executeSQL(`BEGIN;
      UPDATE heimdall_managed.operations SET state='confirmed'
        WHERE product_id='${schema}' AND environment='verification' AND operation_id='${workspace.operationId}';
      UPDATE heimdall_managed.workspaces SET lifecycle='pending',mutation_blocked=true
        WHERE product_id='${schema}' AND environment='verification' AND workspace_id='${workspace.workspaceId}';
      COMMIT;`);
    const gateObservedAt = performance.now();
    if (businessWrite) {
      await expectDenied(
        await writeResource(workspace.workspaceId, "release-resource", recipientCookie),
        403,
      );
    }
    const swept = await measured("reconcileConfirmed", () => reconcile(cookie));
    assert.equal(swept.status, 200);
    const summary = await swept.json();
    assert(
      summary.operations.some(
        ({ operationId, disposition }) =>
          operationId === workspace.operationId && disposition === "completed",
      ),
    );
    await expectDenied(await request(resourcePath, { headers: recipientHeaders }), 200);
    if (measure)
      adapterCost.fromPendingCommitObservationToAllowedReadMs = Math.round(
        performance.now() - gateObservedAt,
      );
    const sweptAgain = await reconcile(cookie);
    assert.equal(sweptAgain.status, 200);
    assert(
      !(await sweptAgain.json()).operations.some(
        ({ operationId }) => operationId === workspace.operationId,
      ),
    );
    const metricsPath = "/workspace-operations/metrics";
    await expectDenied(await request(metricsPath, { headers: recipientHeaders }), 403);
    const metrics = await request(metricsPath, { headers });
    assert.equal(metrics.status, 200);
    const observedMetrics = await metrics.json();
    assert.deepEqual(Object.keys(observedMetrics).sort(), [
      "attempts",
      "blocked",
      "cleanupLagMs",
      "lastSuccessAt",
      "queueAgeMs",
    ]);
    assert(
      Number.isSafeInteger(observedMetrics.attempts) &&
        Number.isSafeInteger(observedMetrics.blocked),
    );
    assert(
      Number.isSafeInteger(observedMetrics.lastSuccessAt) && observedMetrics.lastSuccessAt > 0,
    );
    let managedExport;
    if (exportDB) {
      const authHeader = { authorization: "Bearer " + exportToken };
      const exportPath = "/managed-export?kind=operations&workspace=" + workspace.workspaceId;
      const inventoryId = runId + "-" + schema + "-inventory";
      const pageId = runId + "-" + schema + "-page";
      await expectDenied(await request(exportPath + "&operation=" + pageId), 401);
      if (functional && !ledger) {
        assert(otherProductToken && otherProductToken !== exportToken);
        await expectDenied(
          await request(exportPath + "&operation=" + pageId, {
            headers: { authorization: "Bearer " + otherProductToken },
          }),
          401,
        );
      }
      await expectDenied(
        await request("/managed-export?kind=operations&operation=" + pageId, {
          headers: authHeader,
        }),
        400,
      );
      const page = await request(exportPath + "&operation=" + pageId, { headers: authHeader });
      assert.equal(page.status, 200);
      const one = await page.json();
      assert.equal(one.items.length, 1);
      assert.equal(one.nextId, one.items[0].operationId);
      const inventory = await request(exportPath + "&inventory=1&operation=" + inventoryId, {
        headers: authHeader,
      });
      assert.equal(inventory.status, 200);
      const all = await inventory.json();
      assert.equal(all.nextId, null);
      assert.equal(all.items.length, 6);
      assert.deepEqual(all.items[0], one.items[0]);
      assert(
        all.items.every(
          (entry) =>
            entry.workspaceId === workspace.workspaceId &&
            entry.productId === schema &&
            entry.state === "completed" &&
            !Object.keys(entry).some((field) =>
              ["actor", "target", "intent", "name", "keyDigest"].includes(field),
            ),
        ),
      );
      managedExport = { pageId, inventoryId, operations: all.items.length };
    }
    let mixedPersistence;
    if (previousEntry) {
      const completedAudit = await auditDigest(workspace.operationId);
      const transferAudit = await auditDigest(transfer.operationId);
      assert.match(completedAudit, /^[0-9a-f]{64}$/);
      assert.match(transferAudit, /^[0-9a-f]{64}$/);
      await stop();
      start({}, previousCmd);
      await waitForDeployment(runId);
      const afterUpgrade = { cookie: candidateCookie };
      const roles = await request(rolesPath, { headers: afterUpgrade });
      assert.equal(roles.status, 200);
      assert.deepEqual(await roles.json(), { roles: [initialRole, manifest.ownerRole].sort() });
      await expectDenied(await request(resourcePath, { headers: afterUpgrade }), 200);
      const persistedOperation = await request(operationPath, { headers });
      assert.equal(persistedOperation.status, 200);
      assert.deepEqual(await persistedOperation.json(), workspace);
      await expectDenied(
        await request("/auth/logout", {
          method: "POST",
          headers: { ...afterUpgrade, origin },
        }),
        204,
      );
      await expectDenied(await request(resourcePath, { headers: afterUpgrade }), 401);
      assert.equal(await auditDigest(transfer.operationId), transferAudit);
      assert.equal(await auditDigest(workspace.operationId), completedAudit);
      const outbox =
        await executeSQL(`SELECT count(*) FILTER (WHERE d.state='pending' AND d.sink_id='siem') > 0
        AND count(*) = count(*) FILTER (WHERE d.state='pending' AND d.sink_id='siem')
        FROM heimdall.audit_events e LEFT JOIN heimdall.audit_deliveries d
          USING (product_id,environment,event_id)
        WHERE e.product_id='${schema}' AND e.environment='verification';`);
      assert.equal(outbox, "t");
      mixedPersistence = {
        candidateReadPreviousSession: 200,
        candidateResumedPreviousCursor: true,
        previousReadCandidateSession: 200,
        previousReadCandidateOwnership: true,
        previousReadReconciledOperation: true,
        priorAuditDigestPreservedOnUpgrade: true,
        auditDigestsPreservedOnRollback: true,
        pendingOutboxPreserved: true,
        candidateSessionDeniedAfterRollbackLogout: 401,
      };
    }
    await expectDenied(
      await request("/auth/logout", { method: "POST", headers: { ...recipientHeaders, origin } }),
      204,
    );
    const logout = await request("/auth/logout", { method: "POST", headers: { cookie, origin } });
    assert.equal(logout.status, 204);
    const replay = await request("/workspaces", { headers });
    assert.equal(replay.status, 401);
    await replay.body?.cancel();
    if (functional && ledger) await checkEffect(true);
    return {
      product: schema,
      ...(functional && ledger
        ? { effect: { sharedSession: true, scopedAccess: true, logoutRefused: true } }
        : {}),
      ...(remote ? { deployment } : {}),
      session: "issued and logged out",
      discovery: "Acme",
      roles: { acme: [manifest.ownerRole], globex: [] },
      scopedRead: 200,
      ...(measure ? { adapterCost } : {}),
      ...(mixedPersistence ? { mixedPersistence } : {}),
      ...(revocationRace ? { revocationRace } : {}),
      ...(browser
        ? {
            browser: {
              beforeGrant: 403,
              authorized: 204,
              afterRemoval: 403,
              unchangedRow: true,
              survivingRead: 200,
              ...(!ledger ? { foreignToken: 401 } : {}),
            },
          }
        : {}),
      ...(businessWrite
        ? {
            businessWrite: {
              action,
              insufficientRole: 403,
              crossTenantId: 404,
              authorized: 204,
              repeat: 204,
              inactiveWorkspace: 403,
              pendingWorkspace: 403,
              auditUnavailable: 503,
            },
          }
        : {}),
      ...(namedTenants
        ? { namedTenants, beforeExplicitGrant: 403, acmeWrite: 204, globexWrite: 403 }
        : {
            strictSSO: {
              workspace: "globex",
              membership: "allowed by OpenFGA",
              discovery: "omitted",
              roles: [],
              scopedRead: denied.status,
            },
          }),
      onboarding: {
        ...workspace,
        replay: 200,
        changedInput: 409,
        crossOrigin: 403,
        unauthenticated: 401,
        injectedOwner: 400,
        ...(otherWorkspace ? { otherProductOperation: 404, otherProductRoles: [] } : {}),
        discovered: true,
        roles: [manifest.ownerRole],
        emptyScopedRead: 200,
      },
      administration: { grant, assignment, removal, regrant, transfer },
      invitation: {
        issued: 201,
        wrongRecipient: 404,
        expired: 404,
        crossOrigin: 403,
        accepted: 200,
        replay: 200,
        revokedInviter: 403,
      },
      lifecycle: { suspended: 204, unauthorized: 403, blockedResume: 409, resumed: 204 },
      ...(discoveryRebuild ? { discoveryRebuild } : {}),
      reconcile: {
        operator: 200,
        unauthorized: 403,
        confirmedCompleted: true,
        terminalExcluded: true,
      },
      ...(managedExport ? { managedExport } : {}),
      metrics: { operator: 200, unauthorized: 403, lastSuccessRecorded: true },
      otherTenant: 403,
    };
  } finally {
    await browser?.close();
    if (federation && remote) {
      const names = ["HEIMDALL_FEDERATION_CREDENTIAL", "HEIMDALL_TENANT_SSO_POLICIES"];
      if (federation.providerSetup) {
        names.push("HEIMDALL_PROVIDER_SETTINGS", "HEIMDALL_PROVIDER_SETTINGS_TOKEN");
        const tenant = federation.providerSetup.workspace;
        assert(["acme", "globex"].includes(tenant));
        await executeSQL(`BEGIN;
          DELETE FROM ${schema}.sso_publications WHERE environment='verification' AND workspace_id='${tenant}';
          DELETE FROM ${schema}.sso_candidates WHERE environment='verification' AND workspace_id='${tenant}';
          COMMIT;`);
      }
      if (federation.cleanup)
        names.push(
          "HEIMDALL_DIRECTORY_OPERATOR_SUBJECT",
          "HEIMDALL_DIRECTORY_ORGANIZATION",
          "HEIMDALL_DIRECTORY_WORKSPACES",
        );
      for (const name of names) {
        const cleanup = spawnSync(
          "railway",
          [
            "variable",
            "set",
            "--service",
            "reference-" + schema,
            "--environment",
            "verification",
            "--skip-deploys",
            name + "=",
          ],
          { stdio: "ignore", timeout: 30000 },
        );
        assert.equal(cleanup.status, 0, "Could not clear disposable federation variables");
      }
    }
    await stop();
  }
}
