import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Pool } from "pg";
import { PostgresBindings } from "../../src/internal/binding.js";
import { RecordCipher } from "../../src/internal/envelopes.js";
import { HeimdallError } from "../../src/internal/errors.js";
import { createDirectoryDeactivation } from "../../src/internal/postgres/directory-deactivations.js";
import {
  createDirectoryReactivation,
  createDirectoryReactivationRelease,
} from "../../src/internal/postgres/directory-reactivation.js";
import { IdentityRecords } from "../../src/internal/postgres/identity.js";
import { SessionRuntime } from "../../src/internal/sessions-v06/runtime.js";
import { ReauthenticationRequired } from "../../src/internal/sessions-v06/types.js";
import type {
  Actor,
  Deployment,
  Execution,
  Issue,
  Options,
  PageQuery,
  Use,
} from "../../src/internal/sessions-v06/types.js";

const pool = new Pool({ connectionString: process.env.HEIMDALL_SESSION_TEST_DB! });
const fixture = JSON.parse(
  readFileSync(process.env.HEIMDALL_SESSION_TEST_FIXTURE!, "utf8"),
) as Pick<Options, "clients" | "workspace"> & { deployment: Deployment };
const address = process.env.HEIMDALL_SESSION_TEST_ISSUER!;
const keys = { initial: Buffer.alloc(32, 23), successor: Buffer.alloc(32, 77) };
type Command = {
  op: string;
  deployment: Deployment;
  clientId: string;
  issue: Issue;
  use: Use;
  execution?: Execution;
  actor: Actor;
  target: string;
  operationId: string;
  revision: string;
  page: PageQuery;
  key?: "initial" | "successor";
  credential: Parameters<PostgresBindings["bind"]>[0] & { previousId: string };
};
async function call(path: string, body: unknown, signal: AbortSignal) {
  const response = await fetch(address + path, {
    body: JSON.stringify(body),
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
  });
  if (response.status === 401) throw new HeimdallError("unauthenticated");
  if (response.status !== 200) throw new HeimdallError("unavailable");
  return response.json();
}
async function dispatch(command: Command, signal: AbortSignal) {
  const deployment = command.deployment ?? fixture.deployment;
  const clientId = command.clientId ?? "mobile";
  const runtime = new SessionRuntime(pool, deployment, {
    clients: fixture.clients,
    workspace: {
      ...fixture.workspace,
      resolve: (scope, inner) => call("/policy", scope, inner),
    },
    cipher: new RecordCipher(command.key ?? "initial", keys),
    verifyAccess: (scope, token, inner) => call("/verify", { scope, token }, inner),
    async exchangeRefresh(scope, token, inner, capture) {
      const result = await call("/refresh", { scope, token }, inner);
      await capture(result.tokens);
      return result;
    },
    async revokeRefresh(scope, token, inner) {
      await call("/revoke", { scope, token }, inner);
    },
    authorizeManagement: async (_scope, actor) => actor.principal === "operator",
  });
  const bindings = new PostgresBindings(pool, { ...deployment, clientId });
  const options = {
    ...deployment,
    organizationId: "org",
    token: "test-directory",
    transportProfile: "loopback" as const,
  };
  const identityGate = IdentityRecords.forRetainedRuntime(
    pool,
    deployment.productId,
    deployment.environment,
    true,
  );
  const identity = { issuer: deployment.issuer, subject: command.target };
  switch (command.op) {
    case "begin":
      return runtime.begin(clientId, signal, command.execution);
    case "issue":
      return runtime.issue(clientId, command.issue, signal);
    case "use": {
      const used = await runtime.use(clientId, command.use, signal);
      return {
        family: used.family,
        subject: used.live.subject,
        hasEnterpriseEvidence: used.enterpriseEvidence !== undefined,
      };
    }
    case "check":
      return runtime.check(clientId, command.use, signal);
    case "refresh":
      return runtime.refresh(clientId, command.use, signal);
    case "list":
      return runtime.list(command.actor, command.target, command.page, signal);
    case "revoke":
      return runtime.revoke(command.actor, command.target, command.operationId, signal);
    case "revokeAll":
      return runtime.revokeAll(command.actor, command.target, command.operationId, signal);
    case "revokeByClient":
      return runtime.revokeByClient(command.actor, command.target, command.operationId, signal);
    case "cleanupOperation":
      return runtime.cleanupOperation(command.operationId, signal);
    case "retryProviderCleanup":
      return runtime.retryProviderCleanup(command.actor, clientId, signal);
    case "observeDirectory":
      return createDirectoryDeactivation(pool, options)(command.target, signal);
    case "prepareDirectoryReactivation":
      return createDirectoryReactivation(pool, options)(command.target, command.revision, signal);
    case "releaseDirectoryReactivation":
      await createDirectoryReactivationRelease(pool, options)(
        { subject: command.target, revision: command.revision, enrollments: [] },
        signal,
      );
      return {};
    case "readIdentityDenial":
      return { denied: await identityGate.check(identity, signal) };
    case "observeIdentityInactive":
      await identityGate.invalidate(
        {
          ...identity,
          context: "bearer",
          tokenDigest: "a".repeat(64),
          reason: "identity_inactive",
        },
        signal,
      );
      return {};
    case "bind":
      return bindings.bind(command.credential, signal);
    case "rotate":
      return bindings.rotate(command.credential, signal);
    default:
      throw new HeimdallError("invalid_argument");
  }
}
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  try {
    const ok = await dispatch(JSON.parse(line), AbortSignal.timeout(7000));
    process.stdout.write(JSON.stringify({ ok }) + "\n");
  } catch (error) {
    const code =
      error instanceof ReauthenticationRequired
        ? "reauth_required"
        : error instanceof HeimdallError
          ? error.code
          : "unavailable";
    process.stdout.write(JSON.stringify({ error: code }) + "\n");
  }
}
await pool.end();
