import { createHeimdall, HeimdallError } from "@techsavvyash/heimdall-sdk";
import { createManagedPostgresStorage } from "@techsavvyash/heimdall-sdk/postgres";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";

const { Pool } = createRequire(import.meta.url)("pg");
const pool = new Pool({
  connectionString: process.env.HEIMDALL_BINDING_DATABASE_URL,
  connectionTimeoutMillis: 3000,
  statement_timeout: 5000,
});
pool.on("error", () => {});
const policyVersion = "identity-v1";

async function run({ op, options, raw, workspace, key }) {
  const { config, manifest, operator } = options;
  const { issuer, productId, environment } = config;
  const storage = createManagedPostgresStorage(pool, {
    productId,
    environment,
    auditSinks: ["siem"],
  });
  const signal = AbortSignal.timeout(18000);
  if (op === "ready") {
    await storage.ready(signal);
    return { ready: true };
  }
  const app = await createHeimdall(
    JSON.stringify(config),
    JSON.stringify(manifest),
    {
      storage,
      policyVersion,
      identityFreshnessMs: 0,
      credentials: {
        clientSecret: async () => options.clientSecret,
        openfgaKey: async () => options.openfgaKey,
      },
      authorizeWorkspaceCreation: async (actor) => actor.subject === operator,
    },
    { signal },
  );
  const actor = await app.tokens.verify(raw, { signal });
  if (
    actor.kind !== "human" ||
    actor.subject !== operator ||
    actor.issuer !== issuer ||
    actor.productId !== productId ||
    actor.environment !== environment ||
    actor.policyVersion !== policyVersion
  )
    throw new HeimdallError("unauthenticated");
  switch (op) {
    case "verify":
      return { verified: true };
    case "create": {
      const { status, operationId, workspaceId } = await app.onboarding.create(
        actor,
        { name: "Upgrade", idempotencyKey: key },
        { signal },
      );
      return { status, operationId, workspaceId };
    }
    case "can":
      return { allowed: await app.tenant(workspace).can(actor, "invoice.read", { signal }) };
    default:
      throw new HeimdallError("invalid_argument");
  }
}

try {
  for await (const line of createInterface({ input: process.stdin })) {
    let reply;
    try {
      const { request } = JSON.parse(line);
      reply = { ok: await run(request) };
    } catch (error) {
      reply = { error: error instanceof HeimdallError ? error.code : "unexpected" };
    }
    process.stdout.write(JSON.stringify(reply) + "\n");
  }
} finally {
  await pool.end();
}
