import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { setupProduct } from "../../sdk/typescript/dist/provisioning/index.js";
import { readDemoSettings } from "../../examples/ledger/documents/client.mjs";
import { withDemoDatabase } from "../../examples/ledger/documents/database.mjs";
import { provider, systemCredential } from "../../examples/ledger/documents/provider-zitadel.mjs";
import { seedWorkspace } from "../../examples/ledger/documents/seed-workspace.mjs";

const fromLedger = createRequire(new URL("../../examples/ledger/package.json", import.meta.url));
const { Pool } = fromLedger("pg");
const secrets = "deploy/local/secrets";
const stack = process.env.HEIMDALL_DEMO_STACK;
assert(stack === "compose" || stack === "helm");
const stateDir = join(secrets, stack === "helm" ? "kind/demo" : "demo");
const issuer = "http://127.0.0.1:8088";

const secret = async (name) => {
  const stat = await lstat(name);
  assert(stat.isFile() && (stat.mode & 0o777) === 0o600);
  return readFile(name, "utf8");
};
export const save = async (path, value) =>
  writeFile(path, JSON.stringify(value), { flag: "wx", mode: 0o600 });
export const restore = async (path) => JSON.parse(await secret(path));
function sign(name, key) {
  return systemCredential(issuer, name, key);
}

export async function empty() {
  // The fixture overlay adds a public certificate, never a user or a grant.
  const api = provider(
    issuer,
    sign("heimdall-fixture-admin", await secret(join(secrets, "fixture-admin.key"))),
    sign("login-client", await secret(join(secrets, "login.key"))),
    AbortSignal.timeout(15000),
  );
  assert.equal(await api.findOrganizationByName(), null);
  const result = await fetch(issuer + "/v2/users", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization:
        "Bearer " +
        sign("heimdall-fixture-admin", await secret(join(secrets, "fixture-admin.key")))(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query: { limit: 100 } }),
  });
  assert(result.ok);
  const roster = await result.json();
  assert.equal(Number(roster.details.totalResult), roster.result.length);
  assert.equal(roster.result.length, 1);
  assert(roster.result[0].human && roster.result[0].username.split("@")[0] === "zitadel-admin");
}

async function grants({ config, openfgaKey }) {
  assert.equal(config.openfga.url, "http://127.0.0.1:8089");
  const res = await fetch(config.openfga.url + "/stores/" + config.openfga.storeId + "/read", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ page_size: 100 }),
    headers: { Authorization: "Bearer " + openfgaKey, "Content-Type": "application/json" },
  });
  assert(res.ok);
  const { tuples, continuation_token: more } = await res.json();
  assert(!more && tuples.length >= 3);
  return tuples
    .map((t) => JSON.stringify([t.key.object, t.key.relation, t.key.user, t.key.condition]))
    .sort();
}

// Give a second product its own ZITADEL project, client, audience, graph,
// workspace and encryption key. Reuse the issuer, the accounts and PostgreSQL.
// Both backends must reject cookies issued to the other product.
async function archive(temp, settings, accounts, pool, upgrade) {
  const path = join(temp, "archive.json");
  const original = upgrade ? await restore(path) : null;
  const signal = AbortSignal.timeout(150000);
  const { HEIMDALL_POSTGRES_ADMIN_PASSWORD: password } = parseEnv(
    await secret(join(secrets, "stack.env")),
  );
  const operator = sign("heimdall-fixture-admin", await secret(join(secrets, "fixture-admin.key")));
  const { organization } = await restore(join(stateDir, ".env.documents-provider.json"));
  const manifest = { ...settings.manifest, productId: "archive" };
  const credentials = join(temp, "archive-client.json");
  const config = await withDemoDatabase(
    { password, stateDir, signal },
    async ({ setupPool, databaseUrl }) => {
      assert(databaseUrl === settings.databaseUrl);
      const result = await setupProduct(
        setupPool,
        {
          productId: manifest.productId,
          environment: settings.config.environment,
          issuer,
          openfgaUrl: settings.config.openfga.url,
          organizationId: organization.id,
          projectName: "Heimdall Archive",
          transportProfile: "loopback",
        },
        JSON.stringify(manifest),
        {
          zitadelToken: operator(),
          openfgaToken: settings.openfgaKey,
          async saveSecret(applicationId, clientId, secret, operation) {
            operation.throwIfAborted();
            await save(credentials, { applicationId, clientId, secret });
          },
          async hasSecret(applicationId, clientId, operation) {
            operation.throwIfAborted();
            const current = await restore(credentials);
            return current.applicationId === applicationId && current.clientId === clientId;
          },
        },
        signal,
      );
      return result.web;
    },
  );
  const client = await restore(credentials);
  assert(config.clientId === client.clientId);
  for (const key of ["productId", "audience", "clientId", "zitadelProjectId"])
    assert.notEqual(config[key], settings.config[key]);
  assert.notEqual(config.openfga.storeId, settings.config.openfga.storeId);
  const variant = {
    ...settings,
    config,
    manifest,
    clientSecret: client.secret,
    key: original?.key ?? randomBytes(32).toString("base64"),
  };
  delete variant.workspaceId;
  if (original) variant.workspaceId = original.workspaceId;
  Object.assign(variant, await seedWorkspace(variant, pool, accounts, signal));
  assert.notEqual(variant.workspaceId, settings.workspaceId);
  if (original) assert(isDeepStrictEqual(original, variant));
  else await save(path, variant);
  return { settings: variant, path };
}

export async function products(temp, upgrade, run) {
  const path = join(stateDir, "runtime.json");
  const settings = await readDemoSettings(path);
  assert.equal(settings.config.issuer, issuer);
  assert.equal(settings.config.productId, "documents");
  assert.equal(new URL(settings.databaseUrl).host, "127.0.0.1:55432");
  await secret(path);
  const accounts = await restore(join(stateDir, "accounts.json"));
  const pool = new Pool({ connectionString: settings.databaseUrl, connectionTimeoutMillis: 5000 });
  try {
    const other = await archive(temp, settings, accounts, pool, upgrade);
    const apps = [{ settings, path }, other];
    const bothGrants = async () => Promise.all(apps.map((app) => grants(app.settings)));
    const record = join(temp, "installation.json");
    if (upgrade) {
      const original = await restore(record);
      assert(isDeepStrictEqual(original, { settings, accounts, grants: await bothGrants() }));
    }
    await run({ apps, accounts, pool });
    if (!upgrade) await save(record, { settings, accounts, grants: await bothGrants() });
  } finally {
    await pool.end();
  }
}
