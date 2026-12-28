// An installed-consumer boundary. No imports from the SDK implementation.
import { productRequest } from "./policy-product.mjs";
import { policyCommand, policyOptions } from "./policy-worker.mjs";
import { authorityCommand, authorityOptions } from "./authority-worker.mjs";
import { lifecycleWorker } from "./operations-lifecycle.mjs";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { createHeimdall, createPKCE, HeimdallError } from "@techsavvyash/heimdall-sdk";
import { Heimdall, createPKCE as effectPKCE } from "@techsavvyash/heimdall-sdk/effect";
import {
  createAuditDelivery,
  createDirectoryCleanup,
  createDirectoryDeactivation,
  createDirectoryReactivation,
  createDirectoryReactivationRelease,
  createManagedPostgresStorage,
} from "@techsavvyash/heimdall-sdk/postgres";
import * as ManagedRuntime from "effect/ManagedRuntime";
import pg from "pg";

const pool = new pg.Pool({
  connectionString: process.env.HEIMDALL_BINDING_DATABASE_URL,
  max: 5,
  statement_timeout: 5000,
  connectionTimeoutMillis: 3000,
});
pool.on("error", () => {});
const principals = new Map();
let app;
let service;
let config;
let fixedWorkspace;
let lifecycle;
let claims = 0;
let settings;
const fetchLive = globalThis.fetch;
async function waitAtGate(target, signal) {
  const endpoint = new URL(target);
  if (
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password
  )
    throw new HeimdallError("invalid_argument");
  const result = await fetchLive(endpoint, { method: "POST", redirect: "error", signal });
  if (result.status !== 204) throw new HeimdallError("unavailable");
}

async function refreshWithGate(refresh, gate) {
  globalThis.fetch = async (target, request) => {
    const response = await fetchLive(target, request);
    if (
      String(target) === config.issuer + "/oauth/v2/token" &&
      request?.body instanceof URLSearchParams &&
      request.body.get("grant_type") === "refresh_token" &&
      response.status === 200
    ) {
      try {
        await waitAtGate(gate, request.signal);
      } catch (error) {
        await response.body.cancel();
        throw error;
      }
    }
    return response;
  };
  try {
    return await refresh();
  } finally {
    globalThis.fetch = fetchLive;
  }
}
const fail = () => {
  throw new HeimdallError("unavailable");
};
const publicPolicy = { revision: "v1", methods: ["password"], enrollment: { kind: "public" } };
function makeOptions(s, legacy) {
  const { productId, environment } = s.config;
  const storage = createManagedPostgresStorage(pool, {
    productId,
    environment,
    auditSinks: ["siem"],
    ...(!legacy
      ? { boundSessions: { activeKeyId: "test", keys: { test: Buffer.from(s.key, "base64") } } }
      : {}),
  });
  const identity = {
    clients: s.clients,
    loginCredential: async () => s.loginToken,
    zitadelAPIAudience: s.zitadelAPIAudience,
    ...(s.federationCallbackUri ? { federationCallbackUri: s.federationCallbackUri } : {}),
    ...(s.flowLifetimeMs ? { flowLifetimeMs: s.flowLifetimeMs } : {}),
    ...(s.registration ? { registration: s.registration } : {}),
    ...(s.recovery ? { recovery: s.recovery } : {}),
    policy: async (scope) => {
      if (settings.policyDown) fail();
      return settings.policies?.[scope.workspaceId] ?? settings.policy ?? publicPolicy;
    },
    workspace: {
      authenticationAge: { minMs: 100, maxMs: 28800000 },
      idle: { minMs: 100, maxMs: 28800000 },
      async resolve(scope) {
        if (settings.policyDown) fail();
        return (
          settings.clientRules?.[scope.clientId]?.[scope.workspaceId] ??
          settings.rules?.[scope.workspaceId] ??
          null
        );
      },
    },
    async verifyInvitation(_, ref) {
      return ref === settings.invitationRef ? settings.invitation : undefined;
    },
    async readDirectory() {
      if (settings.directoryDown) fail();
      return settings.directory ?? { state: "missing" };
    },
    async claimEnrollment({ admission, recipient }) {
      if (
        !settings.sponsor ||
        recipient.subject !== settings.expectedRecipient ||
        !admission.idempotencyKey
      )
        return null;
      claims++;
      if (settings.changeOnClaim) settings.policy = settings.changeOnClaim;
      return { issuer: s.config.issuer, subject: settings.sponsor };
    },
    async authorizeManagement(_, actor) {
      return actor.subject === s.operator;
    },
  };
  return {
    storage,
    policyVersion: "identity-v1",
    identityFreshnessMs: s.identityFreshnessMs ?? 0,
    credentials: { clientSecret: async () => s.clientSecret, openfgaKey: async () => s.openfgaKey },
    ...(legacy ? {} : { identity }),
    ...(s.authority ? authorityOptions(s, () => settings) : {}),
    ...(s.policyStack ? policyOptions(s, () => settings) : {}),
    authorizeWorkspaceCreation: async (actor) => actor.subject === s.operator,
    membershipDirectory: {
      permission: "members.manage",
      activeKeyId: "member",
      keys: { member: Buffer.from(s.cursorKey, "base64") },
      resolveKind: async ({ issuer, subject }) => {
        if (issuer !== s.config.issuer) fail();
        return subject === s.directoryAgent ? "agent" : "human";
      },
      zitadel: {
        displayNamePermission: s.directoryDisplayPermission ?? "members.manage",
        token: async () => {
          if (settings.enrichmentDown) fail();
          return s.adminToken;
        },
      },
    },
  };
}
async function command(q, call) {
  if (q.op === "deliver") return createAuditDelivery(pool, q.input).deliver(100, call.signal);
  if (q.op === "ready" || q.op === "init") {
    const s = q.options;
    const options = makeOptions(s, q.legacy);
    if (s.oauth) {
      const { resource, issuer, clients, format, policies, secret } = s.oauth;
      options.clientPolicies = policies;
      options.oauth = {
        resource,
        clients,
        format,
        authorizationServer: {
          issuer,
          jwksUri: issuer + "/jwks",
          introspectionEndpoint: issuer + "/introspect",
          clientId: "api",
          clientSecret: async () => secret,
        },
        async resolveSession(grant) {
          if (settings.linkDown) fail();
          return isDeepStrictEqual(grant, settings.oauthGrant)
            ? (settings.oauthLink ?? null)
            : null;
        },
      };
    }
    lifecycle = s.lifecycle && lifecycleWorker(s, pool, () => settings.lifecycle);
    if (lifecycle) Object.assign(options, lifecycle.options);
    if (s.config.productId === "support") delete options.membershipDirectory;
    fixedWorkspace = s.fixedWorkspace;
    if (q.op === "ready") {
      await options.storage.ready(call.signal);
      return { ready: true };
    }
    if (service) {
      await service.dispose();
      service = undefined;
    }
    if (q.effect) {
      service = ManagedRuntime.make(
        Heimdall.layer(JSON.stringify(s.config), JSON.stringify(s.manifest), options),
      );
      app = await service.runPromise(Heimdall);
    } else
      app = await createHeimdall(
        JSON.stringify(s.config),
        JSON.stringify(s.manifest),
        options,
        call,
      );
    config = s.config;
    return { ready: true };
  }
  const run = (action) => (service ? service.runPromise(action, { signal: call.signal }) : action);
  const actor = principals.get(q.actor);
  if (q.op.startsWith("lifecycle.")) return lifecycle.dispatch(q, app, actor, run, call);
  if (q.op.startsWith("product."))
    return productRequest(
      q,
      pool,
      config.productId,
      fixedWorkspace,
      app,
      actor,
      run,
      call,
      settings.writeGate && (() => waitAtGate(settings.writeGate, call.signal)),
    );
  if (q.op.startsWith("policy."))
    return policyCommand(q, app, actor, run, call, !!service, settings);
  if (q.op.startsWith("agent.") || q.op.startsWith("task."))
    return authorityCommand(q, app, principals, run, call, !!service, pool);
  if (q.op.startsWith("directory")) {
    const scope = {
      ...config,
      organizationId: q.organizationId,
      token: q.token,
      transportProfile: "loopback",
    };
    switch (q.op) {
      case "directoryObserve":
        return createDirectoryDeactivation(pool, scope)(q.target, call.signal);
      case "directoryPending":
        return createDirectoryCleanup(pool, scope).pending(null, 25, call.signal);
      case "directoryCleanup": {
        const runtime = {
          tenant: (id) => ({
            memberships: {
              async remove(...args) {
                const tenant = await run(app.tenant(id));
                return run(tenant.memberships.remove(...args));
              },
            },
          }),
        };
        return createDirectoryCleanup(pool, scope).reconcile(
          runtime,
          actor,
          { subject: q.target, revision: q.revision, workspaces: q.workspaces },
          call.signal,
        );
      }
      case "directoryPrepare":
        return createDirectoryReactivation(pool, scope)(q.target, q.revision, call.signal);
      case "directoryRelease": {
        await createDirectoryReactivationRelease(pool, scope)(
          { subject: q.target, revision: q.revision, enrollments: q.enrollments },
          call.signal,
        );
        return {};
      }
    }
  }
  switch (q.op) {
    case "claimCount":
      return { claims };
    case "begin":
      return run(app.signIn.begin(q.input, call));
    case "advance":
      return run(app.signIn.advance(q.input, call));
    case "verify": {
      const who = await run(app.tokens.verify(q.raw, call));
      return { subject: who.subject };
    }
    case "pkce":
      return service ? run(effectPKCE()) : createPKCE();
    case "oauth": {
      const actor = await run(app.oauth.authenticate(q.input, call));
      principals.set(q.actor, actor);
      const { clientId, workspaceId, grantedScopes: scopes } = actor.oauth;
      return { clientId, workspaceId, scopes, subject: actor.subject };
    }
    case "authenticate": {
      const p = await run(
        app.authenticate(q.credential, { ...call, activity: q.activity === true }),
      );
      principals.set(q.actor, p);
      return { issuer: p.issuer, subject: p.subject, kind: p.kind, clientId: p.clientId };
    }
    case "refresh": {
      const refresh = () => run(app.sessions.refresh(q.credential, call));
      return settings.refreshGate ? refreshWithGate(refresh, settings.refreshGate) : refresh();
    }
    case "list":
      return run(app.sessions.list(actor, q.target, { ...call, ...q.page }));
    case "revoke":
    case "revokeAll":
    case "revokeByClient":
      return run(app.sessions[q.op](actor, q.target, { ...call, idempotencyKey: q.key }));
    case "retryProviderCleanup":
      return {
        providerCleanup: await run(app.sessions.retryProviderCleanup(actor, q.target, call)),
      };
    case "create":
      return run(app.onboarding.create(actor, { name: q.name, idempotencyKey: q.key }, call));
  }
  const workspace = await run(app.tenant(q.workspace));
  switch (q.op) {
    case "require":
      await run(workspace.require(actor, q.permission, call));
      return {};
    case "timing":
      return { validatedAt: actor.identityValidatedAt, expiresAt: actor.expiresAt };
    case "can":
      return { allowed: await run(workspace.can(actor, q.permission, call)) };
    case "roles":
      return { roles: await run(workspace.roles(actor, call)) };
    case "members":
      return run(workspace.memberships.list(actor, { ...call, ...q.page }));
    case "add":
    case "assignRoles":
    case "remove":
    case "transferOwnership":
      return run(
        workspace.memberships[q.op](
          actor,
          {
            target: { issuer: config.issuer, subject: q.target },
            ...(q.roles ? { roles: q.roles } : {}),
            idempotencyKey: q.key,
          },
          call,
        ),
      );
    default:
      throw new Error("unknown command");
  }
}
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const { scope, request } = JSON.parse(line);
    settings = scope ?? {};
    try {
      const ok = await command(request, { signal: AbortSignal.timeout(18000) });
      process.stdout.write(JSON.stringify({ ok }) + "\n");
    } catch (error) {
      const category = error instanceof HeimdallError ? error.code : "unexpected";
      process.stdout.write(
        JSON.stringify({
          error: category,
          operationId: error instanceof HeimdallError ? error.operationId : undefined,
        }) + "\n",
      );
    }
  }
} finally {
  await service?.dispose();
  await pool.end();
}
