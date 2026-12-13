import assert from "node:assert/strict";
import {
  recoverMembership,
  recoverOwnershipTransfer,
  recoverWorkspaceRetirement,
  recoverWorkspaceCreation,
} from "../src/provisioning/index.js";
import { Pool } from "pg";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  createDirectoryCleanup,
  createDirectoryEnrollment,
  createDirectoryReactivation,
  createDirectoryReactivationRelease,
  createManagedPostgresStorage,
  createPostgresStorage,
} from "../src/postgres.js";
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { Cause, Effect, Exit, Fiber, Option } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { Heimdall as HeimdallService, makeHeimdall } from "../src/effect.js";
import { createHeimdall, HeimdallError, auditEventDigest as auditDigest } from "../src/index.js";
import type { Operation, RuntimeOptions } from "../src/index.js";
import { revokeDirectoryGrant } from "../src/index.js";
import { decodeIdentity, encodeIdentity } from "../src/internal/identity-encoding.js";
import { compileTenantModel } from "../src/internal/tenant-model.js";
import { OperationRecords, type ManagedOperation } from "../src/internal/postgres/operations.js";
import { parseIntent } from "../src/internal/operations.js";
const read = (name: string) =>
  JSON.parse(readFileSync(new URL("../../../contracts/fixtures/" + name, import.meta.url), "utf8"));
const base = read("configuration-v1.json");
const token = read("token-verification.json");
const status = read("identity-status.json")[0];
const membershipImport = read("membership-import.json");
const raw = token.vectors.find((v: { name: string }) => v.name === "valid").token;
const cases = read("runtime-startup.json") as { name: string; failure: string; expected: string }[];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function setup(failure = "", environment = "production", usePinnedResource = true) {
  vi.spyOn(Date, "now").mockReturnValue(token.now);
  const config = { ...base.config, environment, issuer: token.issuer, audience: token.audience };
  const resourceRuntime =
    usePinnedResource && failure === "resource" && process.env.HEIMDALL_TEST_RESOURCE_RUNTIME;
  const pinned =
    resourceRuntime ||
    (environment === "onboarding-ts" && process.env.HEIMDALL_TEST_PINNED_OPENFGA);
  if (pinned) {
    config.environment += "-pinned";
    config.openfga = JSON.parse(pinned).ts;
    config.transportProfile = "loopback";
  }
  const manifest = structuredClone(
    failure === "resource" ? read("resource-model-v1.json")[0].manifest : base.manifest,
  );
  if (failure === "snapshots") {
    const f = read("permission-snapshot-v1.json");
    manifest.permissions = f.permissions;
    manifest.roles.owner = f.permissions;
    manifest.roles.approver = f.allowed;
  }
  config.manifestVersion = manifest.version;
  if (pinned)
    manifest.clients.web = {
      redirectUris: ["http://127.0.0.1:9090/callback"],
      transportProfile: "loopback",
    };
  const artifact = compileTenantModel(manifest, config);
  const realFetch = globalThis.fetch;
  const metadata = JSON.parse(
    JSON.stringify(read("oidc-discovery.json").metadata).replaceAll(
      "https://identity.example.test",
      token.issuer,
    ),
  );
  metadata.jwks_uri = token.issuer + "/keys";
  if (failure === "issuer") metadata.issuer += "/";
  if (failure === "introspection") metadata.introspection_endpoint = token.issuer + "/unexpected";
  const importKey = ["onboarding-ts", "directory-ts"].includes(environment)
    ? generateKeyPairSync("rsa", { modulusLength: 2048 })
    : null;
  const extraSubjects = new Map<string, string>();
  const issue = (subject: string) => {
    const body = [
      JSON.stringify({ alg: "RS256", kid: "membership-import" }),
      JSON.stringify({
        iss: config.issuer,
        sub: subject,
        aud: config.audience,
        iat: Math.floor(token.now / 1000),
        exp: status.introspection.exp,
      }),
    ]
      .map((value) => Buffer.from(value).toString("base64url"))
      .join(".");
    const bearer =
      body + "." + sign("sha256", Buffer.from(body), importKey!.privateKey).toString("base64url");
    extraSubjects.set(bearer, subject);
    return bearer;
  };
  const events: Record<string, unknown>[] = [];
  const fga = { writes: 0, fault: "none", ownerCount: 0 };
  const tuples: { user: string; object: string; relation: string }[] = [];
  const order: string[] = [];
  const options: RuntimeOptions = {
    policyVersion: failure === "policy" ? "bad\n" : "p1",
    credentials: {
      clientSecret: async () => "secret",
      openfgaKey: async () => {
        if (failure === "credential") throw new Error("secret");
        return pinned ? process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY! : "key";
      },
    },
    storage: {
      productId: failure === "scope" ? "support" : "ledger",
      environment: "production",
      ready: async () => {
        order.push("ready");
        if (failure === "storage") throw new Error("secret");
      },
      identity: { check: async () => false, invalidate: async () => {} },
      appendAudit: async (e) => {
        events.push(e);
        return {
          productId: e.productId as string,
          environment: e.environment as string,
          eventId: e.eventId as string,
          recordedAt: e.recordedAt as number,
          payloadDigest: auditDigest(e),
        };
      },
    },
  };
  if (failure === "missing") Object.assign(options.storage, { ready: undefined });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === config.issuer + "/v2/users/member-to-administer") {
        return Response.json({
          user: {
            userId: "member-to-administer",
            state: "USER_STATE_ACTIVE",
            human: {},
            details: { resourceOwner: "org-a" },
          },
        });
      }
      if (url === config.issuer + "/scim/v2/org-a/Users/member-to-administer") {
        return Response.json({
          id: "member-to-administer",
          active: true,
          externalId: "directory-key",
        });
      }
      if (url.endsWith("openid-configuration")) {
        order.push("discovery");
        return Response.json(metadata, { status: failure === "discovery" ? 503 : 200 });
      }
      if (pinned && url.startsWith(config.openfga.url + "/stores/")) {
        const forward = (path: string, body?: unknown) =>
          realFetch(config.openfga.url + path, {
            signal: init?.signal ?? null,
            headers: {
              authorization: "Bearer " + process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY,
              "content-type": "application/json",
            },
            ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
          });
        if (url.endsWith("/read") && fga.fault === "before_dispatch")
          return Response.json({}, { status: 429, headers: { "retry-after": "5" } });
        if (!url.endsWith("/write"))
          return forward(
            new URL(url).pathname,
            init?.body ? JSON.parse(String(init.body)) : undefined,
          );
        fga.writes++;
        if (fga.fault === "lost_before_apply") throw new Error("simulated interrupted write");
        const mutation = JSON.parse(String(init?.body));
        const response = await forward(new URL(url).pathname, mutation);
        if (!response.ok) return response;
        const owner = artifact.roles[manifest.ownerRole]!.assignment;
        const object = (mutation.writes?.tuple_keys ?? mutation.deletes?.tuple_keys)?.[0]?.object;
        const owners = await forward("/stores/" + config.openfga.storeId + "/read", {
          tuple_key: { object, relation: owner },
          consistency: "HIGHER_CONSISTENCY",
        });
        fga.ownerCount = (await owners.json()).tuples.length;
        if (
          fga.fault === "lost_response" ||
          (fga.fault === "lost_owner_delete" &&
            mutation.deletes?.tuple_keys.some(
              (tuple: { relation: string }) => tuple.relation === owner,
            ))
        ) {
          await response.body?.cancel();
          throw new Error("simulated lost response");
        }
        return response;
      }
      if (url.includes("authorization-models")) {
        order.push("model");
        return Response.json({
          authorization_model: {
            ...(artifact.model as object),
            id: failure === "model" ? "wrong" : config.openfga.modelId,
          },
        });
      }
      if (url.endsWith("/read")) {
        if (fga.fault === "before_dispatch")
          return Response.json({}, { status: 429, headers: { "retry-after": "5" } });
        const { tuple_key: key, consistency } = JSON.parse(String(init?.body));
        if (consistency !== "HIGHER_CONSISTENCY") return Response.json({}, { status: 400 });
        return Response.json({
          tuples: tuples
            .filter(
              (tuple) =>
                tuple.object === key.object &&
                (!key.relation || tuple.relation === key.relation) &&
                (!key.user || tuple.user === key.user),
            )
            .map((key) => ({ key })),
        });
      }
      if (url.endsWith("/write")) {
        fga.writes++;
        if (fga.fault === "lost_before_apply") throw new Error("simulated interrupted write");
        const mutation = JSON.parse(String(init?.body));
        for (const tuple of mutation.deletes?.tuple_keys ?? []) {
          const index = tuples.findIndex(
            (item) =>
              item.user === tuple.user &&
              item.object === tuple.object &&
              item.relation === tuple.relation,
          );
          if (index < 0) return Response.json({}, { status: 400 });
          tuples.splice(index, 1);
        }
        tuples.push(...(mutation.writes?.tuple_keys ?? []));
        const owner = artifact.roles[base.manifest.ownerRole]!.assignment;
        const object = (mutation.writes?.tuple_keys ?? mutation.deletes?.tuple_keys)?.[0]?.object;
        fga.ownerCount = tuples.filter(
          (tuple) => tuple.object === object && tuple.relation === owner,
        ).length;
        if (
          fga.fault === "lost_response" ||
          (fga.fault === "lost_owner_delete" &&
            mutation.deletes?.tuple_keys.some(
              (tuple: { relation: string }) => tuple.relation === owner,
            ))
        )
          throw new Error("simulated lost response");
        return Response.json({});
      }
      if (failure === "snapshots" && (url.endsWith("/batch-check") || url.endsWith("/check"))) {
        const { checks, tuple_key, authorization_model_id, consistency } = JSON.parse(
          String(init?.body),
        );
        assert.equal(authorization_model_id, config.openfga.modelId);
        assert.equal(consistency, "HIGHER_CONSISTENCY");
        const allowed = (key: { object: string; relation: string; user: string }) => {
          assert.equal(key.user, encodeIdentity(token.issuer, token.subject));
          return key.object === "workspace:acme" && Number(key.relation.slice(2)) % 3 !== 1;
        };
        if (!checks) return Response.json({ allowed: allowed(tuple_key) });
        order.push("batch." + checks.length);
        const entries = checks
          .map((c: { correlation_id: string; tuple_key: Parameters<typeof allowed>[0] }) => [
            c.correlation_id,
            { allowed: allowed(c.tuple_key) },
          ])
          .reverse();
        if (fga.fault === "second" && order.filter((s) => s.startsWith("batch.")).length === 2)
          entries.pop();
        return Response.json({ result: Object.fromEntries(entries) });
      }
      if (url.endsWith("/check")) {
        order.push("check");
        const check = JSON.parse(String(init?.body));
        const importedUser = encodeIdentity(config.issuer, membershipImport.target);
        if (
          check.authorization_model_id === config.openfga.modelId &&
          check.consistency === "HIGHER_CONSISTENCY" &&
          check.tuple_key.user === importedUser
        ) {
          const direct = tuples.filter(
            (tuple) => tuple.user === importedUser && tuple.object === check.tuple_key.object,
          );
          const member = direct.some((tuple) => tuple.relation === "member");
          const permission = Object.keys(artifact.permissions).find(
            (name) => artifact.permissions[name] === check.tuple_key.relation,
          );
          return Response.json({
            allowed:
              member &&
              (check.tuple_key.relation === "member" ||
                Object.keys(artifact.roles).some(
                  (role) =>
                    permission &&
                    manifest.roles[role]?.includes(permission) &&
                    direct.some((tuple) => tuple.relation === artifact.roles[role]!.assignment),
                )),
          });
        }
        if (
          check.authorization_model_id !== config.openfga.modelId ||
          check.consistency !== "HIGHER_CONSISTENCY" ||
          check.tuple_key.user !==
            "user:" +
              Buffer.from(
                JSON.stringify([token.issuer, token.subject]).replace(
                  /[\u007f-\uffff]/g,
                  (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
                ),
              ).toString("base64url") ||
          ![
            "member",
            ...(failure === "resource"
              ? Object.values(artifact.resources!.invoice!.permissions)
              : []),
            artifact.permissions["invoice.approve"],
            ...Object.values(artifact.roles).flatMap((r) => [r.effective, r.delegate]),
          ].includes(check.tuple_key.relation)
        )
          return new Response(null, { status: 400 });
        if (check.tuple_key.object === "workspace:outage")
          return new Response(null, { status: 503 });
        if (failure === "resource" && check.tuple_key.object.startsWith("resource_")) {
          const expected = `resource_invoice:${createHash("sha256").update("acme:invoice-42").digest("hex")}`;
          return Response.json({
            allowed:
              check.tuple_key.object === expected &&
              check.tuple_key.relation === artifact.resources!.invoice!.permissions.approve &&
              check.contextual_tuples?.tuple_keys.length === 1 &&
              check.contextual_tuples.tuple_keys[0].object === expected &&
              check.contextual_tuples.tuple_keys[0].user === "workspace:acme" &&
              check.contextual_tuples.tuple_keys[0].relation === "parent",
          });
        }
        const subjectTuples = tuples.filter(
          (tuple) => tuple.object === check.tuple_key.object && tuple.user === check.tuple_key.user,
        );
        const actorRoles = Object.keys(artifact.roles).filter((role) =>
          subjectTuples.some((tuple) => tuple.relation === artifact.roles[role]!.assignment),
        );
        const permitted = actorRoles.some(
          (role) =>
            check.tuple_key.relation === artifact.roles[role]!.effective ||
            base.manifest.delegation[role]?.some(
              (target: string) => check.tuple_key.relation === artifact.roles[target]!.delegate,
            ),
        );
        return Response.json({
          allowed:
            (permitted && subjectTuples.some((tuple) => tuple.relation === "member")) ||
            (check.tuple_key.object === "workspace:acme" &&
              ["member", "p_0", artifact.roles.approver!.effective].includes(
                check.tuple_key.relation,
              )) ||
            (check.tuple_key.relation === "member" &&
              tuples.some(
                (tuple) => tuple.object === check.tuple_key.object && tuple.relation === "member",
              )),
        });
      }
      if (url.endsWith("/keys"))
        return Response.json(
          importKey
            ? {
                keys: [
                  ...token.jwks.keys,
                  {
                    ...importKey.publicKey.export({ format: "jwk" }),
                    kid: "membership-import",
                    alg: "RS256",
                  },
                ],
              }
            : token.jwks,
        );
      if (url.endsWith("/introspect")) {
        const subject = extraSubjects.get(
          new URLSearchParams(String(init?.body)).get("token") ?? "",
        );
        return Response.json(
          subject ? { ...status.introspection, sub: subject } : status.introspection,
        );
      }
      for (const subject of extraSubjects.values()) {
        if (url === config.issuer + "/v2/users/" + subject)
          return Response.json({
            user: {
              userId: subject,
              state: "USER_STATE_ACTIVE",
              ...(subject === membershipImport.operator ? { machine: {} } : { human: {} }),
            },
          });
      }
      return Response.json(status.user);
    }),
  );
  return {
    config,
    manifest,
    options,
    events,
    order,
    fga,
    realFetch,
    artifact,
    resourceRuntime,
    issue,
  };
}
test.each(cases)("public runtime startup $name", async (c) => {
  const s = setup(c.failure);
  const abort = new AbortController();
  if (c.failure === "cancelled") abort.abort();
  const result = await createHeimdall(
    JSON.stringify(s.config),
    JSON.stringify(base.manifest),
    s.options,
    { signal: abort.signal },
  ).then(
    () => "ready",
    (e) => e.code,
  );
  expect(result).toBe(c.expected);
  expect(s.events).toHaveLength(0);
});
test.each(cases)("Effect runtime startup $name", async (c) => {
  const s = setup(c.failure);
  const abort = new AbortController();
  if (c.failure === "cancelled") abort.abort();
  const initialize = Effect.scoped(
    makeHeimdall(JSON.stringify(s.config), JSON.stringify(s.manifest), s.options),
  );
  expect(s.order).toEqual([]);
  const exit = await Effect.runPromiseExit(initialize, { signal: abort.signal });
  const result = Exit.isSuccess(exit)
    ? "ready"
    : Cause.hasInterruptsOnly(exit.cause)
      ? "cancelled"
      : Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.code;
  expect(result).toBe(c.expected);
  expect(c.failure !== "cancelled" || s.order.length === 0).toBe(true);
  expect(s.events).toHaveLength(0);
});
test("the Effect layer lazily provides audited bearer, tenant, role and resource checks", async () => {
  const s = setup("resource", "production", false);
  s.options.resourceAccess = async (ref) => ref.workspaceId === "acme";
  const config = JSON.stringify(s.config);
  const manifest = JSON.stringify(s.manifest);
  const layer = HeimdallService.layer(config, manifest, s.options);
  const program = Effect.gen(function* () {
    const runtime = yield* HeimdallService;
    const authenticate = runtime.tokens.verify(raw);
    expect(s.events).toEqual([]);
    const actor = yield* authenticate;
    const tenant = yield* runtime.tenant("acme");
    yield* tenant.require(actor, "invoice.approve");
    expect(yield* tenant.roles(actor)).toContain("approver");
    const invoice = tenant.resource("invoice", "invoice-42");
    const check = invoice.can(actor, "approve");
    const beforeCheck = s.events.length;
    expect(yield* check).toBe(true);
    expect(s.events.slice(beforeCheck).map((e) => e.outcome)).toEqual(["requested", "allow"]);
    const other = yield* runtime.tenant("globex");
    yield* other
      .resource("invoice", "invoice-42")
      .require(actor, "approve")
      .pipe(
        Effect.match({
          onFailure: (failure) => expect(failure).toMatchObject({ code: "forbidden" }),
          onSuccess: () => expect.unreachable("resource crossed workspace boundary"),
        }),
      );
    const outage = yield* runtime.tenant("outage");
    return yield* outage.can(actor, "invoice.approve");
  }).pipe(Effect.provide(layer));
  expect(s.order).toEqual([]);
  await expect(Effect.runPromise(program)).rejects.toMatchObject({ code: "unavailable" });
  expect(s.events.map((e) => e.outcome).slice(-2)).toEqual(["requested", "unavailable"]);
  expect(s.order.slice(0, 3)).toEqual(["ready", "discovery", "model"]);
});
test("a configuration defect bypasses the typed Effect recovery channel", async () => {
  const s = setup();
  const defect = new Error("fault injected into SDK configuration access");
  Object.defineProperty(s.options, "policyVersion", {
    get() {
      throw defect;
    },
  });
  const result = await Effect.runPromiseExit(
    Effect.scoped(
      makeHeimdall(JSON.stringify(s.config), JSON.stringify(s.manifest), s.options).pipe(
        Effect.catch(() => Effect.succeed("typed recovery")),
      ),
    ),
  );
  expect(Exit.isFailure(result) && Cause.hasDies(result.cause)).toBe(true);
  expect(Exit.isFailure(result) && Cause.squash(result.cause)).toBe(defect);
  expect(s.order).toEqual([]);
});
test.each(["Promise", "Effect"])(
  "%s redacts domain errors from the identity port",
  async (surface) => {
    const s = setup();
    const rejected = Object.assign(new HeimdallError("unavailable", "safe-reference"), {
      message: "private connection details",
      cause: new Error("private provider response"),
      unsafe: "provider token",
    });
    s.options.storage.identity.check = async () => {
      throw rejected;
    };
    const args = [JSON.stringify(s.config), JSON.stringify(s.manifest), s.options] as const;
    const call = { signal: new AbortController().signal };
    const observed =
      surface === "Promise"
        ? (await createHeimdall(...args, call)).tokens.verify(raw, call)
        : Effect.runPromise(
            Effect.scoped(
              Effect.flatMap(makeHeimdall(...args), (runtime) => runtime.tokens.verify(raw)),
            ),
          );
    const outcome = await observed.catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(HeimdallError);
    expect(outcome).not.toBe(rejected);
    expect(outcome).toMatchObject({
      code: "unavailable",
      message: "unavailable",
      operationId: "safe-reference",
    });
    expect(outcome).not.toHaveProperty("cause");
    expect(outcome).not.toHaveProperty("unsafe");
    expect(s.events.map((event) => event.outcome)).toEqual(["unavailable"]);
  },
);
test("interrupted Effect startup cancels dispatched readiness without advancing", async () => {
  const s = setup();
  const started = Promise.withResolvers<AbortSignal>();
  s.options.storage.ready = (signal) => {
    started.resolve(signal);
    return new Promise(() => {});
  };
  const work = Effect.runFork(
    Effect.scoped(makeHeimdall(JSON.stringify(s.config), JSON.stringify(s.manifest), s.options)),
  );
  const signal = await started.promise;
  await Effect.runPromise(Fiber.interrupt(work));
  expect(signal.aborted).toBe(true);
  expect(s.order).toEqual([]);
  expect(s.events).toEqual([]);
});
test.each([false, true])(
  "interrupted Effect authorization awaits durable finalization (failed receipt: %s)",
  async (badReceipt) => {
    const s = setup();
    const dispatched = Promise.withResolvers<AbortSignal>();
    const writing = Promise.withResolvers<AbortSignal>();
    const commit = Promise.withResolvers<void>();
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input, init) => {
        if (!String(input).endsWith("/check")) return originalFetch(input, init);
        dispatched.resolve(init!.signal!);
        return new Promise(() => {});
      }),
    );
    const append = s.options.storage.appendAudit;
    s.options.storage.appendAudit = async (event, signal) => {
      if (event.eventType === "heimdall.authorization.completed") {
        writing.resolve(signal);
        await commit.promise;
        const receipt = await append(event, signal);
        return badReceipt ? { ...receipt, payloadDigest: "" } : receipt;
      }
      return append(event, signal);
    };
    const work = Effect.runFork(
      Effect.scoped(
        Effect.gen(function* () {
          const auth = yield* makeHeimdall(
            JSON.stringify(s.config),
            JSON.stringify(s.manifest),
            s.options,
          );
          const actor = yield* auth.tokens.verify(raw);
          const tenant = yield* auth.tenant("acme");
          return yield* tenant.can(actor, "invoice.approve");
        }),
      ),
    );
    const signal = await dispatched.promise;
    expect(s.events.map((event) => event.outcome)).toEqual(["succeeded", "requested"]);
    const interrupted = Effect.runPromise(Fiber.interrupt(work));
    const auditSignal = await writing.promise;
    const beforeRelease = work.pollUnsafe();
    commit.resolve();
    await interrupted;
    expect(signal.aborted).toBe(true);
    expect(auditSignal.aborted).toBe(false);
    expect(beforeRelease).toBeUndefined();
    expect(s.events.map((event) => event.outcome)).toEqual(["succeeded", "requested", "cancelled"]);
    const exit = work.pollUnsafe()!;
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    const error = Exit.isFailure(exit)
      ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
      : undefined;
    expect(error?.code).toBe(badReceipt ? "audit_unavailable" : undefined);
  },
);
test("closing an Effect client waits for detached work and aborts SDK-owned JWKS refresh", async () => {
  const s = setup();
  const dispatched = Promise.withResolvers<AbortSignal>();
  const originalFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input, init) => {
      if (!String(input).endsWith("/keys")) return originalFetch(input, init);
      const signal = init!.signal!;
      dispatched.resolve(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("closed")), { once: true });
      });
    }),
  );
  const { auth, work } = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const auth = yield* makeHeimdall(
          JSON.stringify(s.config),
          JSON.stringify(s.manifest),
          s.options,
        );
        const work = yield* Effect.forkDetach(auth.tokens.verify(raw));
        yield* Effect.promise(() => dispatched.promise);
        return { auth, work };
      }),
    ),
  );
  expect((await dispatched.promise).aborted).toBe(true);
  expect(s.events.map((event) => event.outcome)).toEqual(["cancelled"]);
  expect(work.pollUnsafe()).toBeDefined();
  await expect(Effect.runPromise(auth.tokens.verify(raw))).rejects.toMatchObject({
    code: "cancelled",
  });
});
test.each(["read", "write"] as const)(
  "Effect browser cancellation releases a stalled session %s",
  async (stage) => {
    const s = setup();
    const dispatched = Promise.withResolvers<AbortSignal>();
    const stalled = Promise.withResolvers<null>();
    const expiresAt = token.now + 10000;
    const value = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        productId: "ledger",
        environment: "production",
        issuer: token.issuer,
        subject: token.subject,
        policyVersion: s.options.policyVersion,
        createdAt: token.now,
        lastActivityAt: token.now,
        absoluteExpiresAt: expiresAt + 10000,
        idleExpiresAt: expiresAt,
        accessTokenExpiresAt: expiresAt,
        identityValidatedAt: token.now,
        state: "active",
        accessToken: raw,
      }),
    );
    const touch = vi.fn<
      NonNullable<RuntimeOptions["storage"]["browser"]>["sessions"]["compareAndSwapSession"]
    >((_key, _revision, _value, _expires, signal) => {
      dispatched.resolve(signal!);
      return stalled.promise;
    });
    const unexpected = async () => {
      throw new Error("unexpected session storage operation");
    };
    s.options.storage.browser = {
      login: { start: unexpected, claim: unexpected },
      sessions: {
        getSession: async (_key, signal) => {
          if (stage === "write") return { revision: "1", expiresAt, value };
          dispatched.resolve(signal!);
          return stalled.promise;
        },
        createSession: unexpected,
        compareAndSwapSession: touch,
        deleteSession: unexpected,
      },
    };
    const program = Effect.scoped(
      Effect.gen(function* () {
        const auth = yield* makeHeimdall(
          JSON.stringify(s.config),
          JSON.stringify(s.manifest),
          s.options,
        );
        const browser = yield* auth.createSessions({
          callbackUrl: s.manifest.clients.web.redirectUris[0],
          zitadelAPIAudience: "zitadel",
          returnTo: "/",
        });
        const request = new Request("https://ledger.example.com", {
          headers: {
            cookie:
              "__Host-heimdall-6-ledger-production-session=" +
              Buffer.alloc(32).toString("base64url"),
          },
        });
        return yield* browser.authenticate(request);
      }),
    );
    const work = Effect.runFork(program);
    const signal = await dispatched.promise;
    const interrupted = Effect.runPromise(Fiber.interrupt(work));
    const finished = await Promise.race([interrupted.then(() => true), setTimeout(1000, false)]);
    stalled.resolve(null);
    await interrupted;
    expect(finished).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(touch).toHaveBeenCalledTimes(stage === "write" ? 1 : 0);
    const exit = work.pollUnsafe()!;
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    const error = Exit.isFailure(exit)
      ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
      : undefined;
    expect(error?.code).toBe(stage === "write" ? "outcome_unknown" : undefined);
    expect(error?.operationId ?? "").toMatch(stage === "write" ? /^[a-f0-9-]{36}$/ : /^$/);
  },
);
test("Effect session routes honor the HTTP request signal and remain reusable", async () => {
  const s = setup();
  const issued = {
    state: "a".repeat(43),
    nonce: "b".repeat(43),
    pkceChallenge: "c".repeat(43),
    browserBinding: "d".repeat(43),
    expiresAt: token.now + 1000,
  };
  const unexpected = async () => {
    throw new Error("unexpected session storage operation");
  };
  const loginStart = vi.fn<NonNullable<RuntimeOptions["storage"]["browser"]>["login"]["start"]>(
    async () => issued,
  );
  s.options.storage.browser = {
    login: { start: loginStart, claim: unexpected },
    sessions: {
      getSession: unexpected,
      createSession: unexpected,
      compareAndSwapSession: unexpected,
      deleteSession: unexpected,
    },
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const auth = yield* makeHeimdall(
          JSON.stringify(s.config),
          JSON.stringify(s.manifest),
          s.options,
        );
        const callbackUrl = s.manifest.clients.web.redirectUris[0];
        const browser = yield* auth.createSessions({
          callbackUrl,
          zitadelAPIAudience: "zitadel",
          returnTo: "/",
        });
        const start = browser.start(new Request(callbackUrl));
        expect(loginStart).toHaveBeenCalledTimes(0);
        expect((yield* start).status).toBe(303);
        expect((yield* start).status).toBe(303);
        const request = new Request(callbackUrl, { signal: AbortSignal.abort() });
        const cancelled = yield* Effect.flip(browser.start(request));
        expect(cancelled.code).toBe("cancelled");
        expect(loginStart).toHaveBeenCalledTimes(2);
        const malformed = yield* Effect.flip(browser.callback(new Request(callbackUrl)));
        expect(malformed.code).toBe("unauthenticated");
        const inactive = yield* Effect.flip(
          browser.startFederation(new Request(callbackUrl), "acme"),
        );
        expect(inactive.code).toBe("unavailable");
        const signedOut = yield* browser.logout(
          new Request(callbackUrl, {
            method: "POST",
            headers: { origin: new URL(callbackUrl).origin },
          }),
        );
        expect(signedOut.status).toBe(204);
      }),
    ),
  );
});
test("Effect resource discovery remains scoped and refuses unavailable managed capabilities", async () => {
  const s = setup("resource", "production", false);
  s.options.resourceAccess = async (ref) => ref.workspaceId === "acme";
  const signature = { activeKeyId: "first", keys: { first: new Uint8Array(32) } };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const auth = yield* makeHeimdall(
          JSON.stringify(s.config),
          JSON.stringify(s.manifest),
          s.options,
        );
        expect(auth.onboarding).toBeUndefined();
        expect(auth.reconcile).toBeUndefined();
        expect(auth.operationMetrics).toBeUndefined();
        expect(auth.exportManagedPage).toBeUndefined();
        expect(auth.exportManagedInventory).toBeUndefined();
        const actor = yield* auth.tokens.verify(raw);
        const workspaces = yield* auth.createWorkspaceDiscovery({
          ...signature,
          source: {
            scan: async () => ({
              items: [{ workspace: { id: "acme", name: "Acme" }, position: "1" }],
              exhausted: true,
            }),
          },
        });
        expect(yield* workspaces.list(actor)).toEqual({
          items: [{ id: "acme", name: "Acme" }],
          nextCursor: null,
        });
        const tenant = yield* auth.tenant("acme");
        expect(tenant.memberships).toBeUndefined();
        expect(tenant.suspend).toBeUndefined();
        expect(tenant.resume).toBeUndefined();
        expect(tenant.retire).toBeUndefined();
        const invoices = yield* tenant.createResourceDiscovery("invoice", "approve", {
          ...signature,
          queryKey: "active",
          source: {
            scan: async () => ({
              items: [{ resource: { id: "invoice-42", name: "Invoice 42" }, position: "1" }],
              exhausted: true,
            }),
          },
        });
        expect(yield* invoices.list(actor, { limit: 2 })).toEqual({
          items: [{ id: "invoice-42", name: "Invoice 42" }],
          nextCursor: null,
        });
      }),
    ),
  );
});
test("Effect interruption preserves a dispatched managed operation and reconciliation skips replay", async () => {
  const s = setup();
  const pool = new Pool();
  const dispatched = Promise.withResolvers<AbortSignal>();
  const stalled = Promise.withResolvers<Response>();
  const originalFetch = globalThis.fetch;
  const provider = vi.fn<typeof fetch>((input, init) => {
    if (!String(input).endsWith("/write")) return originalFetch(input, init);
    dispatched.resolve(init!.signal!);
    return stalled.promise;
  });
  vi.stubGlobal("fetch", provider);
  let record: ManagedOperation | undefined;
  const transitions: string[] = [];
  s.options.authorizeWorkspaceCreation = async () => true;
  s.options.storage.managed = {
    allows: async () => true,
    source: () => ({ scan: async () => ({ items: [], exhausted: true }) }),
    workspace: async () => null,
    operations(binding) {
      const records = new OperationRecords(pool, binding, []);
      vi.spyOn(records, "findIntent").mockResolvedValue(null);
      vi.spyOn(records, "create").mockImplementation(async (intent, _key, allocation) => {
        record = {
          schemaVersion: 1,
          ...allocation,
          intent: parseIntent(intent),
          fingerprint: "a".repeat(64),
          keyDigest: "b".repeat(64),
          state: "pending",
          dispatchCount: 0,
          generation: 1,
          nextAttemptAt: token.now,
          updatedAt: token.now,
          createdAt: token.now,
        };
        return record;
      });
      vi.spyOn(records, "advance").mockImplementation(
        async (_id, _actor, _generation, transition) => {
          transitions.push(transition);
          record = { ...record!, state: "dispatching", generation: 2, dispatchCount: 1 };
          return record;
        },
      );
      vi.spyOn(records, "scan").mockImplementation(async () => ({
        items: [record!],
        nextOperationId: null,
      }));
      vi.spyOn(records, "operationMetrics").mockResolvedValue({
        blocked: 1,
        attempts: 1,
        queueAgeMs: 0,
      });
      return records;
    },
  };
  const make = makeHeimdall(JSON.stringify(s.config), JSON.stringify(s.manifest), s.options);
  try {
    const work = Effect.runFork(
      Effect.scoped(
        Effect.gen(function* () {
          const auth = yield* make;
          const actor = yield* auth.tokens.verify(raw);
          const tenant = yield* auth.tenant("acme");
          expect(typeof tenant.memberships?.transferOwnership).toBe("function");
          expect(typeof tenant.suspend).toBe("function");
          return yield* auth.onboarding!.create(actor, {
            name: "Acme",
            idempotencyKey: "managed-create",
          });
        }),
      ),
    );
    const signal = await dispatched.promise;
    const interrupted = Effect.runPromise(Fiber.interrupt(work));
    const finished = await Promise.race([interrupted.then(() => true), setTimeout(1000, false)]);
    stalled.resolve(Response.json({}));
    await interrupted;
    expect(finished).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(transitions).toEqual(["dispatch"]);
    const exit = work.pollUnsafe()!;
    const error = Exit.isFailure(exit) && Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toMatchObject({ code: "outcome_unknown", operationId: record!.operationId });
    const observed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const auth = yield* make;
          return [yield* auth.reconcile!(), yield* auth.operationMetrics!()] as const;
        }),
      ),
    );
    expect(observed[0]).toMatchObject({
      attempted: 0,
      blocked: 1,
      operations: [
        { operationId: record!.operationId, disposition: "blocked", reason: "recovery_required" },
      ],
    });
    expect(observed[1]).toEqual({ blocked: 1, attempts: 1, queueAgeMs: 0 });
    expect(provider.mock.calls.filter(([url]) => String(url).endsWith("/write"))).toHaveLength(1);
  } finally {
    await pool.end();
  }
});
test("public bearer verification requires audit and preserves captured ports", async () => {
  const s = setup();
  const signal = new AbortController().signal;
  const runtime = await createHeimdall(
    JSON.stringify(s.config),
    JSON.stringify(base.manifest),
    s.options,
    { signal },
  );
  expect(s.order).toEqual(["ready", "discovery", "model"]);
  s.options.storage.appendAudit = async () => {
    throw new Error("replacement");
  };
  s.options.credentials.clientSecret = async () => {
    throw new Error("replacement");
  };
  const principal = await runtime.tokens.verify(raw, { signal });
  expect(principal.subject).toBe(token.subject);
  expect(principal.productId).toBe("ledger");
  expect(Object.isFrozen(principal)).toBe(true);
  expect(Object.isFrozen(runtime.tokens)).toBe(true);
  expect(s.events.map((e) => e.outcome)).toEqual(["succeeded"]);
  await expect(runtime.tokens.verify("invalid", { signal })).rejects.toThrow("unauthenticated");
  expect(s.events.map((e) => e.outcome)).toEqual(["succeeded", "deny"]);
});
test("typed resource checks bind scope and durably audit the resource", async () => {
  const s = setup("resource");
  if (s.resourceRuntime) {
    s.options.storage.environment = s.config.environment;
    const user = encodeIdentity(token.issuer, token.subject);
    const response = await s.realFetch(
      `${s.config.openfga.url}/stores/${s.config.openfga.storeId}/write`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          authorization_model_id: s.config.openfga.modelId,
          writes: {
            tuple_keys: ["member", s.artifact.roles.approver!.assignment].map((relation) => ({
              user,
              relation,
              object: "workspace:acme",
            })),
          },
        }),
      },
    );
    await response.body?.cancel();
    if (response.status !== 200) throw new Error(`seed resource model: ${response.status}`);
  }
  const signal = new AbortController().signal;
  let active = true;
  let auditAvailable = true;
  s.options.resourceAccess = async (ref) =>
    active && ref.workspaceId === "acme" && ref.id === "invoice-42";
  const append = s.options.storage.appendAudit;
  s.options.storage.appendAudit = async (...args) => {
    if (!auditAvailable && args[0].outcome === "allow") throw new Error("audit unavailable");
    return append(...args);
  };
  const runtime = await createHeimdall(
    JSON.stringify(s.config),
    JSON.stringify(s.manifest),
    s.options,
    { signal },
  );
  const actor = await runtime.tokens.verify(raw, { signal });
  const invoice = runtime.tenant("acme").resource("invoice", "invoice-42");
  expect(await invoice.can(actor, "approve", { signal })).toBe(true);
  expect(
    await runtime
      .tenant("globex")
      .resource("invoice", "invoice-42")
      .can(actor, "approve", { signal }),
  ).toBe(false);
  await expect(invoice.require({ ...actor }, "approve", { signal })).rejects.toThrow(
    "unauthenticated",
  );
  await expect(invoice.require(actor, "missing", { signal })).rejects.toThrow("invalid_argument");
  active = false;
  await expect(invoice.require(actor, "approve", { signal })).rejects.toThrow("forbidden");
  expect(
    s.events
      .filter((e) => e.action === "invoice.approve")
      .map((e) => [e.target, e.outcome, e.tenantId]),
  ).toEqual([
    [{ type: "resource_invoice", id: "invoice-42" }, "requested", "acme"],
    [{ type: "resource_invoice", id: "invoice-42" }, "allow", "acme"],
    [{ type: "resource_invoice", id: "invoice-42" }, "requested", "globex"],
    [{ type: "resource_invoice", id: "invoice-42" }, "deny", "globex"],
    [{ type: "resource_invoice", id: "invoice-42" }, "requested", "acme"],
    [{ type: "resource_invoice", id: "invoice-42" }, "deny", "acme"],
  ]);
  active = true;
  const options = {
    queryKey: "open",
    scanBudget: 1,
    activeKeyId: "cursor",
    keys: { cursor: Buffer.alloc(32, 5) },
    source: {
      async scan({ after }: { after: string | null }) {
        const id = after ? "invoice-42" : "invoice-43";
        return { items: [{ resource: { id, name: id }, position: id }], exhausted: !!after };
      },
    },
  };
  expect(() =>
    runtime.tenant("acme").createResourceDiscovery("invoice", "approve", {
      ...options,
      conditions: async () => ({ attributes: { "resource.amount": 5000 } }),
    }),
  ).toThrow("invalid_argument");
  const discover = runtime.tenant("acme").createResourceDiscovery("invoice", "approve", options);
  const first = await discover.list(actor, { signal });
  expect(first.items).toEqual([]);
  expect(first.nextCursor).toBeTruthy();
  await expect(discover.list(actor, { signal, cursor: first.nextCursor! })).resolves.toEqual({
    items: [{ id: "invoice-42", name: "invoice-42" }],
    nextCursor: null,
  });
  await expect(
    runtime
      .tenant("acme")
      .createResourceDiscovery("invoice", "approve", { ...options, queryKey: "closed" })
      .list(actor, { signal, cursor: first.nextCursor! }),
  ).rejects.toThrow("invalid_argument");
  await expect(
    runtime
      .tenant("globex")
      .createResourceDiscovery("invoice", "approve", options)
      .list(actor, { signal, cursor: first.nextCursor! }),
  ).rejects.toThrow("invalid_argument");
  auditAvailable = false;
  await expect(invoice.require(actor, "approve", { signal })).rejects.toThrow("audit_unavailable");
});
test("public runtime bounds nonsettling readiness and rejects absent audit", async () => {
  const s = setup();
  s.options.storage.ready = () => new Promise(() => {});
  await expect(
    createHeimdall(JSON.stringify(s.config), JSON.stringify(base.manifest), s.options, {
      signal: AbortSignal.timeout(20),
    }),
  ).rejects.toThrow("deadline_exceeded");
  Object.assign(s.options.storage, { appendAudit: undefined });
  await expect(
    createHeimdall(JSON.stringify(s.config), JSON.stringify(base.manifest), s.options, {
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("invalid_argument");
});
test("public authentication never releases a principal on failed audit", async () => {
  const s = setup();
  s.options.storage.appendAudit = async () => {
    throw new Error("sensitive store error");
  };
  const signal = new AbortController().signal;
  const runtime = await createHeimdall(
    JSON.stringify(s.config),
    JSON.stringify(base.manifest),
    s.options,
    { signal },
  );
  await expect(runtime.tokens.verify(raw, { signal })).rejects.toThrow("audit_unavailable");
});
test("startup captures ports and policy before readiness yields", async () => {
  const s = setup();
  s.options.storage.ready = async () => {
    s.options.policyVersion = "changed";
    s.options.credentials.clientSecret = async () => {
      throw new Error("replacement");
    };
    s.options.storage.appendAudit = async () => {
      throw new Error("replacement");
    };
  };
  const signal = new AbortController().signal;
  const runtime = await createHeimdall(
    JSON.stringify(s.config),
    JSON.stringify(base.manifest),
    s.options,
    { signal },
  );
  expect((await runtime.tokens.verify(raw, { signal })).policyVersion).toBe("p1");
  expect(s.events).toHaveLength(1);
});

test.each(
  read("postgres-runtime.json") as {
    name: string;
    productId: string;
    environment: string;
    auditSinks: string[];
    valid: boolean;
  }[],
)("PostgreSQL factory $name", async (c) => {
  const pool = new Pool();
  const connect = vi.spyOn(pool, "connect");
  try {
    let result = false;
    try {
      const storage = createPostgresStorage(pool, c);
      result = storage.productId === c.productId && Object.isFrozen(storage);
    } catch (error) {
      if ((error as { code: string }).code !== "invalid_argument") throw error;
    }
    expect(result).toBe(c.valid);
    expect(connect).not.toHaveBeenCalled();
  } finally {
    await pool.end();
  }
});

test.skipIf(!process.env.HEIMDALL_TEST_DATABASE_URL || !!process.env.HEIMDALL_TEST_READ_PEER)(
  "public runtime uses PostgreSQL readiness denial and durable audit",
  async () => {
    const s = setup("", "public-ts");
    const pool = new Pool({
      connectionString: process.env.HEIMDALL_TEST_DATABASE_URL,
      options: "-c role=heimdall_public_runtime",
    });
    const signal = new AbortController().signal;
    const sinks = ["siem"];
    const storage = createPostgresStorage(pool, {
      ...s.config,
      auditSinks: sinks,
      sessions: { keyUsagePool: pool, activeKeyId: "k1", keys: { k1: Buffer.alloc(32, 7) } },
    });
    sinks[0] = "changed";
    s.options.storage = storage;
    try {
      const runtime = await createHeimdall(
        JSON.stringify(s.config),
        JSON.stringify(base.manifest),
        s.options,
        { signal },
      );
      const callbackUrl = base.manifest.clients.web.redirectUris[0];
      const sessionOptions = { callbackUrl, returnTo: "/workspaces", zitadelAPIAudience: "api" };
      await expect(
        runtime.createSessions(
          { ...sessionOptions, callbackUrl: "https://other.example/callback" },
          { signal },
        ),
      ).rejects.toThrow("invalid_argument");
      const sessions = await runtime.createSessions(sessionOptions, { signal });
      const response = await sessions.start(new Request(new URL("/auth/start", callbackUrl)));
      expect(response.status).toBe(303);
      expect(response.headers.get("set-cookie")).toMatch(/^__Host-heimdall-/);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM heimdall.records WHERE environment='public-ts' AND kind='login'",
          )
        ).rows[0].count,
      ).toBe(1);
      const actor = await runtime.tokens.verify(raw, { signal });
      expect(await runtime.tenant("acme").can(actor, "invoice.approve", { signal })).toBe(true);
      await expect(
        runtime.tenant("globex").require(actor, "invoice.approve", { signal }),
      ).rejects.toThrow("forbidden");
      await expect(
        runtime.tenant("outage").can(actor, "invoice.approve", { signal }),
      ).rejects.toThrow("unavailable");
      await expect(
        runtime.tenant("acme").can({ ...actor }, "invoice.approve", { signal }),
      ).rejects.toThrow("unauthenticated");
      await expect(runtime.tokens.verify("invalid", { signal })).rejects.toThrow("unauthenticated");
      expect(await runtime.tenant("acme").roles(actor, { signal })).toEqual(["approver"]);
      expect(await runtime.tenant("globex").roles(actor, { signal })).toEqual([]);
      await expect(runtime.tenant("outage").roles(actor, { signal })).rejects.toThrow(
        "unavailable",
      );
      const roleAudit = await pool.query(
        "SELECT event FROM heimdall.audit_events WHERE environment='public-ts'",
      );
      const eventsForRoles = roleAudit.rows.map(({ event }) =>
        JSON.parse(Buffer.from(event.payload, "base64url").toString()),
      );
      const parent = eventsForRoles.find(
        (event) =>
          event.tenantId === "acme" &&
          event.action === "roles.list" &&
          event.outcome === "requested",
      );
      expect(
        eventsForRoles.filter((event) => event.parentDecisionId === parent.decisionId),
      ).toHaveLength(8);
      const discovery = runtime.createWorkspaceDiscovery({
        scanBudget: 1,
        activeKeyId: "cursor",
        keys: { cursor: Buffer.alloc(32, 4) },
        source: {
          scan: async ({ after }) => {
            const id = after === null ? "globex" : after === "globex" ? "acme" : "outage";
            return {
              items: [{ workspace: { id, name: "Shared name" }, position: id }],
              exhausted: id !== "globex",
            };
          },
        },
      });
      const sparse = await discovery.list(actor, { signal });
      expect(sparse.items).toEqual([]);
      expect(sparse.nextCursor).toMatch(/^hc1\./);
      const page = await discovery.list(actor, { signal, cursor: sparse.nextCursor! });
      expect(page).toEqual({ items: [{ id: "acme", name: "Shared name" }], nextCursor: null });
      await expect(
        discovery.list(actor, { signal, cursor: sparse.nextCursor! + "x" }),
      ).rejects.toThrow("invalid_argument");
      const unavailable = runtime.createWorkspaceDiscovery({
        activeKeyId: "cursor",
        keys: { cursor: Buffer.alloc(32, 4) },
        source: {
          scan: async () => ({
            items: [{ workspace: { id: "outage", name: "Unavailable" }, position: "outage" }],
            exhausted: true,
          }),
        },
      });
      await expect(unavailable.list(actor, { signal })).rejects.toThrow("unavailable");
      await storage.identity.invalidate(
        {
          issuer: token.issuer,
          subject: token.subject,
          context: "bearer",
          tokenDigest: "a".repeat(64),
          reason: "identity_inactive",
        },
        signal,
      );
      await expect(runtime.tokens.verify(raw, { signal })).rejects.toThrow("unauthenticated");
      const events = await pool.query(
        "SELECT count(*)::int AS count FROM heimdall.audit_events WHERE product_id='ledger' AND environment='public-ts'",
      );
      expect(events.rows[0].count).toBe(45);
      const delivery = await pool.query(
        "SELECT sink_id, count(*)::int AS count FROM heimdall.audit_deliveries WHERE product_id='ledger' AND environment='public-ts' GROUP BY sink_id",
      );
      expect(delivery.rows).toEqual([{ sink_id: "siem", count: 45 }]);
      await expect(storage.appendAudit({}, signal)).rejects.toThrow("invalid_argument");
      expect((await pool.query("SELECT 1 AS alive")).rows[0].alive).toBe(1);
    } finally {
      await pool.end();
    }
    await expect(
      createHeimdall(JSON.stringify(s.config), JSON.stringify(base.manifest), s.options, {
        signal,
      }),
    ).rejects.toThrow("unavailable");
  },
);

test.skipIf(!process.env.HEIMDALL_TEST_DATABASE_URL || !!process.env.HEIMDALL_TEST_READ_PEER)(
  "managed runtime gates every tenant read and owns candidate discovery",
  async () => {
    const s = setup("", "managed-ts");
    const dsn = process.env.HEIMDALL_TEST_DATABASE_URL;
    const pool = new Pool({ connectionString: dsn, options: "-c role=heimdall_public_runtime" });
    const admin = new Pool({ connectionString: dsn });
    const signal = new AbortController().signal;
    try {
      s.options.storage = createManagedPostgresStorage(pool, { ...s.config, auditSinks: [] });
      const runtime = await createHeimdall(
        JSON.stringify(s.config),
        JSON.stringify(base.manifest),
        s.options,
        { signal },
      );
      const actor = await runtime.tokens.verify(raw, { signal });
      const principal =
        "user:" +
        Buffer.from(
          JSON.stringify([token.issuer, token.subject]).replace(
            /[\u007f-\uffff]/g,
            (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
          ),
        ).toString("base64url");
      await admin.query(
        "INSERT INTO heimdall_managed.workspaces(product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at) VALUES('ledger','managed-ts','acme','Acme','active',false,1,1)",
      );
      await admin.query(
        "INSERT INTO heimdall_managed.membership_candidates(product_id,environment,workspace_id,identity_hash,principal,observed_at) VALUES('ledger','managed-ts','acme',sha256(convert_to($1,'UTF8')),$1,1)",
        [principal],
      );
      const options = { activeKeyId: "cursor", keys: { cursor: Buffer.alloc(32, 4) } };
      expect(() =>
        runtime.createWorkspaceDiscovery({
          ...options,
          source: { scan: async () => ({ items: [], exhausted: true }) },
        }),
      ).toThrow("invalid_argument");
      const discovery = runtime.createWorkspaceDiscovery(options);
      expect(await runtime.tenant("acme").can(actor, "invoice.approve", { signal })).toBe(true);
      expect(await runtime.tenant("acme").roles(actor, { signal })).toEqual(["approver"]);
      expect((await discovery.list(actor, { signal })).items).toEqual([
        { id: "acme", name: "Acme" },
      ]);
      const requests = s.order.filter((entry) => entry === "check").length;
      await admin.query(
        "UPDATE heimdall_managed.workspaces SET mutation_blocked=true WHERE environment='managed-ts'",
      );
      expect(await runtime.tenant("acme").can(actor, "invoice.approve", { signal })).toBe(false);
      expect(await runtime.tenant("acme").roles(actor, { signal })).toEqual([]);
      expect((await discovery.list(actor, { signal })).items).toEqual([]);
      expect(s.order.filter((entry) => entry === "check")).toHaveLength(requests);
    } finally {
      await Promise.all([pool.end(), admin.end()]);
    }
  },
);

test("public sessions persist browser-bound login through the custom store", async () => {
  const s = setup();
  const signal = new AbortController().signal;
  const writes: string[] = [];
  s.options.sessionStorage = {
    activeKeyId: "k1",
    keys: { k1: Buffer.alloc(32, 7) },
    reserveKeyUsage: async () => {
      writes.push("reserve");
    },
    store: {
      async create(key, value) {
        expect(key).toMatch(/^heimdall\.v1\|ledger\|production\|login\|[a-f0-9]{64}$/);
        expect(Buffer.from(value).toString()).toMatch(/^hr1\.k1\./);
        writes.push("create");
        return "1";
      },
      read: async () => null,
      compareAndSwap: async () => null,
      delete: async () => {},
    },
  };
  const runtime = await createHeimdall(
    JSON.stringify(s.config),
    JSON.stringify(base.manifest),
    s.options,
    { signal },
  );
  const callbackUrl = base.manifest.clients.web.redirectUris[0] as string;
  const sessions = await runtime.createSessions(
    { callbackUrl, returnTo: "/workspaces", zitadelAPIAudience: "zitadel" },
    { signal },
  );
  expect((await sessions.start(new Request(new URL("/auth/start", callbackUrl)))).status).toBe(303);
  expect(writes).toEqual(["reserve", "create"]);
});

test.skipIf(!process.env.HEIMDALL_TEST_DATABASE_URL || !!process.env.HEIMDALL_TEST_READ_PEER)(
  "managed onboarding safely resumes across provider and activation faults",
  async () => {
    const s = setup("", "onboarding-ts");
    const dsn = process.env.HEIMDALL_TEST_DATABASE_URL;
    const pool = new Pool({ connectionString: dsn, options: "-c role=heimdall_public_runtime" });
    const admin = new Pool({ connectionString: dsn });
    const call = { signal: new AbortController().signal };
    const fixture = read("workspace-onboarding.json");
    let approvals = 0;
    let permit = false;
    try {
      s.options.storage = createManagedPostgresStorage(pool, { ...s.config, auditSinks: ["siem"] });
      s.options.authorizeWorkspaceCreation = async () => {
        approvals++;
        return permit;
      };
      const open = () =>
        createHeimdall(JSON.stringify(s.config), JSON.stringify(s.manifest), s.options, call);
      const runtime = await open();
      const actor = await runtime.tokens.verify(raw, call);
      const api = runtime.onboarding!;
      const input = { name: fixture.name, idempotencyKey: fixture.idempotencyKey };
      await expect(api.create(actor, input, call)).rejects.toThrow("forbidden");
      expect(s.fga.writes).toBe(0);
      permit = true;
      const other = await open();
      await expect(other.onboarding!.create(actor, input, call)).rejects.toThrow("unauthenticated");
      const restartedActor = await other.tokens.verify(raw, call);
      const expectedActive = [];
      for (const item of fixture.cases) {
        const request = { ...input, idempotencyKey: input.idempotencyKey + "-" + item.fault };
        const before = s.fga.writes;
        s.fga.fault = item.fault;
        const activationFailure = item.fault === "activation_failure";
        let creationError = "";
        if (activationFailure) {
          await admin.query(`CREATE FUNCTION public.fail_onboarding_ts() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.environment='${s.config.environment}' AND NEW.lifecycle='active' THEN
              RAISE EXCEPTION 'test activation failure'; END IF; RETURN NEW; END $$;
            CREATE TRIGGER fail_onboarding_ts BEFORE UPDATE ON heimdall_managed.workspaces
            FOR EACH ROW EXECUTE FUNCTION public.fail_onboarding_ts()`);
          try {
            creationError = await api.create(actor, request, call).then(
              () => "",
              (error: { code: string }) => error.code,
            );
          } finally {
            await admin.query(
              "DROP TRIGGER fail_onboarding_ts ON heimdall_managed.workspaces; DROP FUNCTION public.fail_onboarding_ts()",
            );
          }
        }
        expect(creationError).toMatch(
          activationFailure ? /^(unavailable|audit_unavailable)$/ : /^$/,
        );
        const result = await api.create(actor, request, call);
        expect(result.status).toBe(item.status);
        expect(result.reason).toBe(item.reason);
        expect(s.fga.writes - before).toBe(item.writes);
        permit = false;
        const count = approvals;
        expect(await api.create(actor, request, call)).toEqual(result);
        expect(approvals).toBe(count);
        await expect(api.create(actor, { ...request, name: "Changed" }, call)).rejects.toThrow(
          "conflict",
        );
        expect(await api.get(actor, result.operationId, call)).toEqual(result);
        const stored = await admin.query(
          `SELECT state,generation FROM heimdall_managed.operations WHERE environment='${s.config.environment}' AND operation_id=$1`,
          [result.operationId],
        );
        const uncertain = ["lost_response", "lost_before_apply"].includes(item.fault);
        expect(stored.rows[0]?.state).toBe(
          activationFailure
            ? "confirmed"
            : uncertain
              ? "uncertain"
              : item.fault === "before_dispatch"
                ? "retryable"
                : "completed",
        );
        expect(await s.options.storage.managed!.allows(result.workspaceId, call.signal)).toBe(
          item.status === "active",
        );
        s.fga.fault = "none";
        const backoff = item.fault === "before_dispatch";
        const due = await admin.query(
          "SELECT next_attempt_at-updated_at AS delay FROM heimdall_managed.operations WHERE operation_id=$1",
          [result.operationId],
        );
        expect(Number(due.rows[0]?.delay)).toBe(backoff ? 5000 : 0);
        const early = backoff ? await other.reconcile!({ ...call, maxOperations: 1 }) : undefined;
        expect(early?.operations).toEqual(backoff ? [] : undefined);
        if (backoff) {
          await admin.query(
            "UPDATE heimdall_managed.operations SET next_attempt_at=updated_at WHERE operation_id=$1",
            [result.operationId],
          );
        }
        const reconciled = await other.reconcile!({ ...call, maxOperations: 1 });
        expect(reconciled.operations).toEqual(
          item.fault === "none"
            ? []
            : [
                {
                  operationId: result.operationId,
                  disposition: uncertain ? "blocked" : "completed",
                  ...(uncertain ? { reason: "recovery_required" } : {}),
                },
              ],
        );
        expect(reconciled.attempted).toBe(uncertain || item.fault === "none" ? 0 : 1);
        const resumed = await other.onboarding!.resume(restartedActor, result.operationId, call);
        expect(resumed).toEqual(
          uncertain
            ? result
            : {
                operationId: result.operationId,
                workspaceId: result.workspaceId,
                status: "active",
              },
        );
        const recovery = {
          operationId: result.operationId,
          initiatingActor: { issuer: actor.issuer, subject: actor.subject },
          expectedGeneration: Number(stored.rows[0]?.generation),
          policyVersion: "p1",
          auditSinks: ["siem"],
          recoveryToken: process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY ?? "new-key",
        };
        const runRecovery = (
          verifyQuiescence: Parameters<typeof recoverWorkspaceCreation>[3]["verifyQuiescence"],
        ) =>
          recoverWorkspaceCreation(
            pool,
            JSON.stringify(s.config),
            JSON.stringify(s.manifest),
            {
              ...recovery,
              verifyQuiescence,
            },
            call.signal,
          );
        await expect(runRecovery(async () => null)).rejects.toThrow(
          uncertain ? "forbidden" : "conflict",
        );
        const recovered = await runRecovery(async (scope) =>
          scope.workspaceId === result.workspaceId &&
          scope.generation === recovery.expectedGeneration
            ? { operatorId: "operator", evidenceId: "drain-record" }
            : null,
        ).catch((error: { code: string }) => error.code);
        expect(recovered).toEqual(
          uncertain
            ? {
                operationId: result.operationId,
                workspaceId: result.workspaceId,
                status: "active",
              }
            : "conflict",
        );
        if (uncertain)
          await runRecovery(async () => null).catch((error: { code: string }) => {
            if (error.code !== "conflict") throw error;
          });
        expectedActive.push(result.workspaceId);
        expect(s.fga.writes - before).toBe(
          item.fault === "before_dispatch"
            ? 1
            : item.writes + Number(item.fault === "lost_before_apply"),
        );
        permit = true;
      }
      const race = { name: "Concurrent", idempotencyKey: "concurrent-create" };
      const beforeRace = s.fga.writes;
      const results = await Promise.all(
        Array.from({ length: 4 }, () => api.create(actor, race, call)),
      );
      expect(new Set(results.map(({ operationId }) => operationId)).size).toBe(1);
      expect(new Set(results.map(({ workspaceId }) => workspaceId)).size).toBe(1);
      expect(s.fga.writes - beforeRace).toBe(1);
      const winner = await api.get(actor, results[0]!.operationId, call);
      expect(winner.status).toBe("active");
      expectedActive.push(winner.workspaceId);
      const changes = runtime.tenant(winner.workspaceId).memberships!;
      const fixtureMembership = read("membership-administration.json");
      const target = { issuer: actor.issuer, subject: fixtureMembership.target };
      const beforeChanges = s.fga.writes;
      const added = await changes.add(
        actor,
        { target, roles: fixtureMembership.initialRoles, idempotencyKey: "add" },
        call,
      );
      expect(added.status).toBe("confirmed");
      const afterAdd = s.fga.writes;
      await expect(
        changes.assignRoles(
          actor,
          { target, roles: [fixtureMembership.unknownRole], idempotencyKey: "unconfigured-role" },
          call,
        ),
      ).rejects.toMatchObject({ code: "invalid_argument" });
      expect(s.fga.writes).toBe(afterAdd);
      expect(
        await changes.add(
          actor,
          { target, roles: fixtureMembership.initialRoles, idempotencyKey: "add" },
          call,
        ),
      ).toEqual(added);
      await expect(
        changes.add(
          actor,
          { target, roles: fixtureMembership.replacementRoles, idempotencyKey: "add" },
          call,
        ),
      ).rejects.toThrow("conflict");
      await expect(
        changes.assignRoles(
          actor,
          { target, roles: [base.manifest.ownerRole], idempotencyKey: "owner" },
          call,
        ),
      ).rejects.toThrow("invalid_argument");
      await expect(
        changes.remove(
          actor,
          {
            target: { issuer: actor.issuer, subject: actor.subject },
            idempotencyKey: "owner-remove",
          },
          call,
        ),
      ).rejects.toThrow("forbidden");
      expect(
        (
          await changes.assignRoles(
            actor,
            { target, roles: fixtureMembership.replacementRoles, idempotencyKey: "assign" },
            call,
          )
        ).status,
      ).toBe("confirmed");
      expect((await changes.remove(actor, { target, idempotencyKey: "remove" }, call)).status).toBe(
        "confirmed",
      );
      expect(s.fga.writes - beforeChanges).toBe(fixtureMembership.confirmedWrites);
      const candidates = await admin.query(
        `SELECT count(*)::int AS count FROM heimdall_managed.membership_candidates WHERE environment='${s.config.environment}' AND workspace_id=$1`,
        [winner.workspaceId],
      );
      expect(candidates.rows[0]?.count).toBe(1);
      const page = await runtime
        .createWorkspaceDiscovery({ activeKeyId: "cursor", keys: { cursor: Buffer.alloc(32, 9) } })
        .list(actor, call);
      expect(page.items.map(({ id }) => id)).toEqual(expectedActive);
      for (const item of fixtureMembership.recoveryCases) {
        const before = s.fga.writes;
        s.fga.fault = item.fault;
        const input = { target, idempotencyKey: "lost-" + item.kind };
        const mutate = () => {
          switch (item.kind) {
            case "add_member":
              return changes.add(actor, { ...input, roles: fixtureMembership.initialRoles }, call);
            case "assign_roles":
              return changes.assignRoles(
                actor,
                { ...input, roles: fixtureMembership.replacementRoles },
                call,
              );
            case "remove_member":
              return changes.remove(actor, input, call);
            default:
              throw new Error("unexpected fixture kind");
          }
        };
        const pending = await mutate();
        expect(pending).toMatchObject({ status: "pending", reason: "recovery_required" });
        expect(await mutate()).toEqual(pending);
        await expect(
          changes.remove(actor, { target, idempotencyKey: "blocked" }, call),
        ).rejects.toThrow("forbidden");
        expect(await s.options.storage.managed!.allows(winner.workspaceId, call.signal)).toBe(
          false,
        );
        expect(s.fga.writes - before).toBe(1);
        const state = await admin.query(
          `SELECT state,generation FROM heimdall_managed.operations WHERE environment='${s.config.environment}' AND operation_id=$1`,
          [pending.operationId],
        );
        expect(state.rows[0]?.state).toBe("uncertain");
        const generation = Number(state.rows[0]?.generation);
        const options = {
          operationId: pending.operationId,
          expectedGeneration: generation,
          policyVersion: "p1",
          initiatingActor: { issuer: actor.issuer, subject: actor.subject },
          recoveryToken: process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY ?? "new-key",
          auditSinks: ["siem"],
          verifyQuiescence: async () => null,
        };
        const recover = (opts: Parameters<typeof recoverMembership>[3]) =>
          recoverMembership(
            pool,
            JSON.stringify(s.config),
            JSON.stringify(s.manifest),
            opts,
            call.signal,
          );
        s.fga.fault = "none";
        await expect(recover(options)).rejects.toThrow("forbidden");
        const verify: Parameters<typeof recoverMembership>[3]["verifyQuiescence"] = async (
          scope,
        ) => {
          expect(scope).toMatchObject({
            operationId: pending.operationId,
            workspaceId: winner.workspaceId,
            kind: item.kind,
            generation,
          });
          return { operatorId: "operator", evidenceId: "membership-drain" };
        };
        const recovered = await recover({ ...options, verifyQuiescence: verify });
        expect(recovered).toEqual({
          operationId: pending.operationId,
          workspaceId: winner.workspaceId,
          status: "confirmed",
        });
        await expect(recover({ ...options, verifyQuiescence: verify })).rejects.toThrow("conflict");
        expect(await mutate()).toEqual(recovered);
        expect(await s.options.storage.managed!.allows(winner.workspaceId, call.signal)).toBe(true);
        expect(s.fga.writes - before).toBe(1 + item.repairWrites);
        const indexed = await admin.query(
          `SELECT count(*)::int AS count FROM heimdall_managed.membership_candidates WHERE environment='${s.config.environment}' AND workspace_id=$1`,
          [winner.workspaceId],
        );
        expect(indexed.rows[0]?.count).toBe(item.candidates);
      }
      const ownership = read("ownership-transfer.json");
      for (const scenario of ownership.cases) {
        const created = await api.create(
          actor,
          { name: scenario.fault, idempotencyKey: "workspace-" + scenario.fault },
          call,
        );
        const operations = runtime.tenant(created.workspaceId).memberships!;
        const input = { target, idempotencyKey: "transfer-" + scenario.fault };
        await expect(operations.transferOwnership(actor, input, call)).rejects.toThrow("conflict");
        await operations.add(
          actor,
          {
            target,
            roles: fixtureMembership.initialRoles,
            idempotencyKey: "prepare-" + scenario.fault,
          },
          call,
        );
        await expect(
          operations.transferOwnership(
            actor,
            {
              target: { issuer: actor.issuer, subject: actor.subject },
              idempotencyKey: "self",
            },
            call,
          ),
        ).rejects.toThrow("invalid_argument");
        const before = s.fga.writes;
        s.fga.fault = scenario.fault;
        const pending = await operations.transferOwnership(actor, input, call);
        expect(pending).toMatchObject({ status: "pending", reason: "recovery_required" });
        expect(s.fga.ownerCount).toBe(scenario.ownersAfterFault);
        expect(await operations.transferOwnership(actor, input, call)).toEqual(pending);
        expect(await s.options.storage.managed!.allows(created.workspaceId, call.signal)).toBe(
          false,
        );
        const state = await admin.query(
          `SELECT generation FROM heimdall_managed.operations WHERE environment='${s.config.environment}' AND operation_id=$1`,
          [pending.operationId],
        );
        s.fga.fault = "none";
        const result = await recoverOwnershipTransfer(
          pool,
          JSON.stringify(s.config),
          JSON.stringify(s.manifest),
          {
            operationId: pending.operationId,
            expectedGeneration: Number(state.rows[0]?.generation),
            policyVersion: "p1",
            initiatingActor: { issuer: actor.issuer, subject: actor.subject },
            recoveryToken: process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY ?? "new-key",
            auditSinks: ["siem"],
            verifyQuiescence: async (scope) => {
              expect(scope.kind).toBe("transfer_owner");
              return { operatorId: "operator", evidenceId: "ownership-drain" };
            },
          },
          call.signal,
        );
        expect(await operations.transferOwnership(actor, input, call)).toEqual(result);
        expect(await s.options.storage.managed!.allows(created.workspaceId, call.signal)).toBe(
          true,
        );
        expect(s.fga.ownerCount).toBe(1);
        expect(s.fga.writes - before).toBe(scenario.totalWrites);
        expect(await runtime.tenant(created.workspaceId).roles(actor, call)).toEqual([]);
      }
      const counts = await admin.query(
        `SELECT count(*)::int AS count FROM heimdall.audit_deliveries WHERE environment='${s.config.environment}' AND sink_id='siem'`,
      );
      expect(counts.rows[0]?.count).toBeGreaterThan(20);
      const audit = await admin.query(
        `SELECT event->>'payload' AS payload FROM heimdall.audit_events WHERE environment='${s.config.environment}'`,
      );
      const recoveryEvents = audit.rows
        .map(({ payload }) => JSON.parse(Buffer.from(payload, "base64url").toString()))
        .filter((event) =>
          ["drain-record", "membership-drain", "ownership-drain"].includes(event.requestId),
        );
      expect(recoveryEvents).toHaveLength(21);
      expect(
        recoveryEvents.every(
          (event) => event.actor.kind === "system" && event.actor.id === "operator",
        ),
      ).toBe(true);
      const checkDirectoryTuples = async (roles: string[]) => {
        if (!process.env.HEIMDALL_TEST_PINNED_OPENFGA) return;
        const artifact = compileTenantModel(s.manifest, s.config);
        const response = await fetch(
          s.config.openfga.url + "/stores/" + s.config.openfga.storeId + "/read",
          {
            method: "POST",
            signal: call.signal,
            body: JSON.stringify({
              tuple_key: {
                user: encodeIdentity(target.issuer, target.subject),
                object: "workspace:" + winner.workspaceId,
              },
              consistency: "HIGHER_CONSISTENCY",
            }),
          },
        );
        if (!response.ok) throw new Error("Pinned OpenFGA tuple read failed");
        const { tuples } = await response.json();
        return (
          (tuples as { key: { relation: string } }[])
            .map(({ key }) => key.relation)
            .sort()
            .join(",") ===
          (roles.length
            ? ["member", ...roles.map((role) => artifact.roles[role]!.assignment)].sort().join(",")
            : "")
        );
      };
      const tupleProof = process.env.HEIMDALL_TEST_PINNED_OPENFGA ? true : undefined;
      const directory = createDirectoryCleanup(pool, { ...s.config, organizationId: "org-a" });
      const queued = await admin.query(
        `INSERT INTO heimdall_directory.deactivations(product_id,environment,identity_hash,issuer,subject,organization_id,observed_at,reason)
         VALUES('ledger',$1,sha256(convert_to($2,'UTF8')),$3,$4,'org-a',1,'inactive') RETURNING revision::text`,
        [
          s.config.environment,
          "user:" +
            Buffer.from(JSON.stringify([target.issuer, target.subject])).toString("base64url"),
          target.issuer,
          target.subject,
        ],
      );
      const plan = {
        subject: target.subject,
        revision: queued.rows[0].revision,
        workspaces: [winner.workspaceId],
      };
      const enroll = createDirectoryEnrollment(pool, {
        ...s.config,
        organizationId: "org-a",
        token: "viewer",
      });
      const enrollment = {
        subject: target.subject,
        workspaceId: winner.workspaceId,
        ruleId: "employee-v1",
        roles: fixtureMembership.initialRoles,
      };
      const granted = await enroll(runtime, actor, enrollment, call.signal);
      expect(granted.status).toBe("confirmed");
      expect(await checkDirectoryTuples(enrollment.roles)).toBe(tupleProof);
      await expect(enroll(runtime, actor, enrollment, call.signal)).resolves.toEqual(granted);
      await expect(
        enroll(runtime, actor, { ...enrollment, roles: [] }, call.signal),
      ).rejects.toThrow("conflict");
      await expect(
        enroll(runtime, actor, { ...enrollment, ruleId: "other-rule" }, call.signal),
      ).rejects.toThrow("conflict");
      expect(
        (
          await admin.query(
            "SELECT operation_id FROM heimdall_directory.enrollments WHERE environment=$1 AND operation_id IS NOT NULL",
            [s.config.environment],
          )
        ).rows,
      ).toEqual([{ operation_id: granted.operationId }]);
      const overlapping = {
        ...enrollment,
        ruleId: "auditors-v1",
        roles: ["approver", "viewer"],
        expectedDirectRoles: ["viewer"],
      };
      await expect(
        enroll(
          runtime,
          actor,
          { ...overlapping, ruleId: "stale-rule", expectedDirectRoles: [] },
          call.signal,
        ),
      ).rejects.toThrow("conflict");
      const shared = await enroll(runtime, actor, overlapping, call.signal);
      expect(shared.status).toBe("confirmed");
      await expect(enroll(runtime, actor, overlapping, call.signal)).resolves.toEqual(shared);
      const recorded = await admin.query(
        "SELECT plan->1 AS roles,plan->2 AS baseline FROM heimdall_directory.enrollments WHERE environment=$1 AND operation_id=$2",
        [s.config.environment, shared.operationId],
      );
      expect(recorded.rows).toEqual([{ roles: ["approver", "viewer"], baseline: ["viewer"] }]);
      await expect(directory.reconcile(runtime, actor, plan, call.signal)).rejects.toThrow(
        "conflict",
      );
      await s.options.storage.identity.invalidate(
        {
          ...target,
          context: "bearer",
          tokenDigest: "0".repeat(64),
          reason: "identity_inactive",
        },
        call.signal,
      );
      await expect(enroll(runtime, actor, enrollment, call.signal)).rejects.toThrow("conflict");
      const revoke = {
        target,
        idempotencyKey: "revoke-directory-roles",
        ruleId: "employee-v1",
        ownerRole: base.manifest.ownerRole,
        currentRoles: ["approver", "viewer"],
        sources: [
          {
            kind: "directory" as const,
            ruleId: "employee-v1",
            roles: fixtureMembership.initialRoles,
          },
          { kind: "independent" as const, roles: [] },
          { kind: "directory" as const, ruleId: "auditors-v1", roles: overlapping.roles },
        ],
      };
      await expect(
        revokeDirectoryGrant(
          changes,
          actor,
          { ...revoke, currentRoles: ["approver"] },
          call.signal,
        ),
      ).rejects.toThrow("conflict");
      const revoked = await revokeDirectoryGrant(changes, actor, revoke, call.signal);
      expect(revoked.status).toBe("confirmed");
      await expect(revokeDirectoryGrant(changes, actor, revoke, call.signal)).resolves.toEqual(
        revoked,
      );
      s.fga.fault = "lost_response";
      const beforeCleanup = s.fga.writes;
      const pending = await directory.reconcile(runtime, actor, plan, call.signal);
      expect(pending).toMatchObject({ status: "pending", reason: "recovery_required" });
      expect(await directory.pending(null, 1, call.signal)).toHaveLength(1);
      await expect(
        directory.reconcile(runtime, actor, { ...plan, workspaces: [] }, call.signal),
      ).rejects.toThrow("conflict");
      expect(await directory.reconcile(runtime, actor, plan, call.signal)).toEqual(pending);
      const operationId = (pending as { operationId: string }).operationId;
      const op = await admin.query(
        "SELECT generation FROM heimdall_managed.operations WHERE environment=$1 AND operation_id=$2",
        [s.config.environment, operationId],
      );
      s.fga.fault = "none";
      await recoverMembership(
        pool,
        JSON.stringify(s.config),
        JSON.stringify(s.manifest),
        {
          operationId,
          expectedGeneration: Number(op.rows[0].generation),
          policyVersion: "p1",
          initiatingActor: { issuer: actor.issuer, subject: actor.subject },
          recoveryToken: process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY ?? "new-key",
          auditSinks: ["siem"],
          verifyQuiescence: async () => ({ operatorId: "operator", evidenceId: "directory-drain" }),
        },
        call.signal,
      );
      await expect(directory.reconcile(runtime, actor, plan, call.signal)).resolves.toEqual({
        status: "confirmed",
      });
      await expect(directory.reconcile(runtime, actor, plan, call.signal)).resolves.toEqual({
        status: "confirmed",
      });
      expect(await directory.pending(null, 1, call.signal)).toEqual([]);
      expect(s.fga.writes - beforeCleanup).toBe(1);
      expect(await checkDirectoryTuples([])).toBe(tupleProof);
      const readerOptions = { ...s.config, organizationId: "org-a", token: "viewer" };
      const reactivation = {
        subject: target.subject,
        revision: plan.revision,
        enrollments: [{ workspaceId: winner.workspaceId, ruleId: enrollment.ruleId }],
      };
      // Move past the earlier local observation on the deterministic runtime clock.
      vi.mocked(Date.now).mockReturnValue(token.now + 1);
      await createDirectoryReactivation(pool, readerOptions)(
        target.subject,
        plan.revision,
        call.signal,
      );
      const release = createDirectoryReactivationRelease(pool, readerOptions);
      await expect(release(reactivation, call.signal)).rejects.toThrow("conflict");
      const restored = await enroll(
        runtime,
        actor,
        { ...enrollment, reactivationRevision: plan.revision },
        call.signal,
      );
      expect(restored.status).toBe("confirmed");
      expect(restored.operationId).not.toBe(granted.operationId);
      expect(await checkDirectoryTuples(enrollment.roles)).toBe(tupleProof);
      await expect(release({ ...reactivation, enrollments: [] }, call.signal)).rejects.toThrow(
        "conflict",
      );
      await expect(s.options.storage.identity.check(target, call.signal)).resolves.toBe(true);
      await release(reactivation, call.signal);
      await release(reactivation, call.signal);
      await expect(s.options.storage.identity.check(target, call.signal)).resolves.toBe(false);
      await s.options.storage.identity.invalidate(
        {
          ...target,
          context: "bearer",
          tokenDigest: "0".repeat(64),
          reason: "identity_inactive",
        },
        call.signal,
      );
      await expect(release(reactivation, call.signal)).rejects.toThrow("conflict");

      const f = membershipImport;
      const operatorToken = s.issue(f.operator);
      const targetToken = s.issue(f.target);
      const importTarget = { issuer: actor.issuer, subject: f.target };
      const initial = {
        target: importTarget,
        roles: f.initialRoles,
        idempotencyKey: "import-first",
      };
      let importAllowed = true;
      s.options.authorizeMembershipImport = async (scope) =>
        importAllowed &&
        scope.actor.issuer === actor.issuer &&
        scope.actor.subject === f.operator &&
        scope.productId === s.config.productId &&
        scope.environment === s.config.environment &&
        [winner.workspaceId, f.missingWorkspace].includes(scope.workspaceId);
      s.options.authorizeWorkspaceLifecycle = async () => true;
      const importer = await open();
      const tenant = importer.tenant(winner.workspaceId);
      const memberships = tenant.memberships!;
      const owner = await importer.tokens.verify(raw, call);
      await expect(importer.tokens.verify(operatorToken, call)).rejects.toThrow("unauthenticated");
      await expect(changes.importMember(operatorToken, initial, call)).rejects.toThrow("forbidden");
      await expect(memberships.importMember(raw, initial, call)).rejects.toThrow("forbidden");
      await expect(memberships.importMember("key", initial, call)).rejects.toThrow(
        "unauthenticated",
      );
      await expect(
        importer.tenant(f.missingWorkspace).memberships!.importMember(operatorToken, initial, call),
      ).rejects.toThrow("forbidden");
      await expect(
        importer.tenant(expectedActive[0]!).memberships!.importMember(operatorToken, initial, call),
      ).rejects.toThrow("forbidden");
      await expect(
        memberships.importMember(
          operatorToken,
          { ...initial, roles: [s.manifest.ownerRole] },
          call,
        ),
      ).rejects.toThrow("invalid_argument");
      await expect(
        memberships.importMember(
          operatorToken,
          { ...initial, target: { issuer: "https://other.invalid", subject: f.target } },
          call,
        ),
      ).rejects.toThrow("invalid_argument");
      await expect(
        memberships.importMember(
          operatorToken,
          { ...initial, target: { issuer: owner.issuer, subject: owner.subject } },
          call,
        ),
      ).rejects.toThrow("forbidden");
      const beforeImport = s.fga.writes;
      const imported = await memberships.importMember(operatorToken, initial, call);
      expect(imported.status).toBe("confirmed");
      expect(await memberships.importMember(operatorToken, initial, call)).toEqual(imported);
      expect(s.fga.writes - beforeImport).toBe(1);
      const recordedImport = await admin.query(
        `SELECT event->>'payload' AS payload FROM heimdall.audit_events
         WHERE environment=$1 AND strpos(convert_from(decode(translate(event->>'payload','-_','+/') ||
           repeat('=',(4-length(event->>'payload')%4)%4),'base64'),'UTF8'),$2)>0`,
        [s.config.environment, imported.operationId],
      );
      const importIntents = recordedImport.rows
        .map(({ payload }) => JSON.parse(Buffer.from(payload, "base64url").toString("utf8")))
        .filter((event) => event.eventType === "heimdall.membership.intent");
      expect(importIntents).toMatchObject([
        {
          action: "membership.import",
          operationId: imported.operationId,
          actor: { subject: f.operator },
        },
      ]);
      const importedPrincipal = await importer.tokens.verify(targetToken, call);
      await expect(tenant.can(importedPrincipal, f.allowedPermission, call)).resolves.toBe(true);
      await expect(tenant.can(importedPrincipal, f.deniedPermission, call)).resolves.toBe(false);
      importAllowed = false;
      await expect(memberships.importMember(operatorToken, initial, call)).rejects.toThrow(
        "forbidden",
      );
      importAllowed = true;
      const changed = { ...initial, roles: f.replacementRoles };
      await expect(memberships.importMember(operatorToken, changed, call)).rejects.toThrow(
        "conflict",
      );
      const next = { ...changed, idempotencyKey: "import-next" };
      expect((await memberships.importMember(operatorToken, next, call)).status).toBe("confirmed");
      expect(await memberships.importMember(operatorToken, initial, call)).toEqual(imported);
      const beforeNoop = s.fga.writes;
      expect(
        (
          await memberships.importMember(
            operatorToken,
            { ...next, idempotencyKey: "import-noop" },
            call,
          )
        ).status,
      ).toBe("confirmed");
      expect(s.fga.writes).toBe(beforeNoop);
      await expect(tenant.can(importedPrincipal, f.deniedPermission, call)).resolves.toBe(true);
      await tenant.suspend!(owner, call);
      const last = { ...initial, idempotencyKey: "import-final", roles: [] };
      await expect(memberships.importMember(operatorToken, last, call)).rejects.toThrow(
        "forbidden",
      );
      await tenant.resume!(owner, call);
      s.fga.fault = f.writeFault;
      const pendingImport = await memberships.importMember(operatorToken, last, call);
      expect(pendingImport).toMatchObject({ status: "pending", reason: "recovery_required" });
      expect(await memberships.importMember(operatorToken, last, call)).toEqual(pendingImport);
      expect(await s.options.storage.managed!.allows(winner.workspaceId, call.signal)).toBe(false);
      s.fga.fault = "none";
      const row = await admin.query(
        "SELECT generation FROM heimdall_managed.operations WHERE operation_id=$1",
        [pendingImport.operationId],
      );
      const repair = {
        operationId: pendingImport.operationId,
        expectedGeneration: Number(row.rows[0]?.generation),
        policyVersion: "p1",
        initiatingActor: { issuer: actor.issuer, subject: f.operator },
        recoveryToken: process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY ?? "new-key",
        auditSinks: ["siem"],
        verifyQuiescence: async () => ({
          operatorId: "repair-operator",
          evidenceId: "import-drain",
        }),
      };
      const confirmed = await recoverMembership(
        pool,
        JSON.stringify(s.config),
        JSON.stringify(s.manifest),
        repair,
        call.signal,
      );
      expect(confirmed.status).toBe("confirmed");
      expect(await memberships.importMember(operatorToken, last, call)).toEqual(confirmed);
      await expect(tenant.can(importedPrincipal, f.allowedPermission, call)).resolves.toBe(false);
      await expect(
        memberships.grantOwner(owner, { target: importTarget, idempotencyKey: "off" }, call),
      ).rejects.toThrow("forbidden");
      if (process.env.HEIMDALL_TEST_PINNED_OPENFGA) {
        await verifyMultipleOwners(s, pool, admin, operatorToken, targetToken, importTarget, call);
        await verifyWorkspaceRetirement(s, pool, admin, targetToken, importTarget, call);
      }
    } finally {
      await Promise.all([pool.end(), admin.end()]);
    }
  },
  process.env.HEIMDALL_TEST_PINNED_OPENFGA_URL ? 180_000 : 60_000,
);

async function verifyMultipleOwners(
  s: ReturnType<typeof setup>,
  pool: Pool,
  admin: Pool,
  operatorToken: string,
  targetToken: string,
  target: { issuer: string; subject: string },
  call: { signal: AbortSignal },
) {
  const fixture = read("multiple-owners.json");
  const manifest = { ...s.manifest, multipleOwners: true };
  s.options.authorizeWorkspaceCreation = async () => true;
  let allowedWorkspace = "";
  s.options.authorizeOwnerImport = async (scope) =>
    scope.workspaceId === allowedWorkspace &&
    scope.actor.subject === membershipImport.operator &&
    scope.roles[0] === manifest.ownerRole;
  const runtime = await createHeimdall(
    JSON.stringify(s.config),
    JSON.stringify(manifest),
    s.options,
    call,
  );
  const owner = await runtime.tokens.verify(raw, call);
  const member = await runtime.tokens.verify(targetToken, call);
  const ownerIdentity = { issuer: owner.issuer, subject: owner.subject };
  const created = await runtime.onboarding!.create(
    owner,
    { name: "Multiple owners", idempotencyKey: "multi-owner" },
    call,
  );
  const tenant = runtime.tenant(created.workspaceId);
  const memberships = tenant.memberships!;
  await memberships.add(
    owner,
    { target, roles: [fixture.baseRole], idempotencyKey: "admin" },
    call,
  );
  await expect(tenant.can(member, fixture.testedPermission, call)).resolves.toBe(false);
  await expect(
    memberships.grantOwner(member, { target, idempotencyKey: "self-grant" }, call),
  ).rejects.toThrow("forbidden");
  await expect(
    memberships.revokeOwner(member, { target: ownerIdentity, idempotencyKey: "demote" }, call),
  ).rejects.toThrow("forbidden");
  await expect(
    memberships.removeOwner(owner, { target: ownerIdentity, idempotencyKey: "last" }, call),
  ).rejects.toThrow("conflict");
  const grant = { target, idempotencyKey: "grant" };
  s.fga.fault = fixture.grantFault;
  const uncertain = await memberships.grantOwner(owner, grant, call);
  expect(uncertain).toMatchObject({ status: "pending", reason: "recovery_required" });
  expect(await memberships.grantOwner(owner, grant, call)).toEqual(uncertain);
  expect(await tenant.can(owner, fixture.testedPermission, call)).toBe(false);
  s.fga.fault = "none";
  const row = await admin.query(
    "SELECT generation FROM heimdall_managed.operations WHERE operation_id=$1",
    [uncertain.operationId],
  );
  const recover = (verifyQuiescence: Parameters<typeof recoverMembership>[3]["verifyQuiescence"]) =>
    recoverMembership(
      pool,
      JSON.stringify(s.config),
      JSON.stringify(manifest),
      {
        operationId: uncertain.operationId,
        expectedGeneration: Number(row.rows[0].generation),
        policyVersion: "p1",
        initiatingActor: ownerIdentity,
        recoveryToken: process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY!,
        auditSinks: ["siem"],
        verifyQuiescence,
      },
      call.signal,
    );
  await expect(recover(async () => null)).rejects.toThrow("forbidden");
  const recovered = await recover(async (scope) =>
    scope.kind === "grant_owner" ? { operatorId: "operator", evidenceId: "owner-drain" } : null,
  );
  expect(recovered.status).toBe("confirmed");
  expect(await tenant.can(owner, fixture.testedPermission, call)).toBe(true);
  expect(await tenant.can(member, fixture.testedPermission, call)).toBe(true);
  expect(
    (await memberships.revokeOwner(owner, { target, idempotencyKey: "revoke" }, call)).status,
  ).toBe("confirmed");
  expect(await memberships.grantOwner(owner, grant, call)).toEqual(recovered);
  expect(await tenant.can(member, fixture.testedPermission, call)).toBe(false);
  await memberships.remove(owner, { target, idempotencyKey: "clean-backfill-target" }, call);
  const seed = { target, idempotencyKey: "owner-import" };
  await expect(memberships.importOwner(operatorToken, seed, call)).rejects.toThrow("forbidden");
  allowedWorkspace = created.workspaceId;
  const seeded = await memberships.importOwner(operatorToken, seed, call);
  expect(seeded.status).toBe("confirmed");
  expect(await memberships.importOwner(operatorToken, seed, call)).toEqual(seeded);
  expect(
    (
      await memberships.transferOwnership(
        owner,
        { target, idempotencyKey: "transfer-to-owner" },
        call,
      )
    ).status,
  ).toBe("confirmed");
  expect(await tenant.can(owner, fixture.testedPermission, call)).toBe(false);
  expect(await tenant.can(member, fixture.testedPermission, call)).toBe(true);
  await expect(
    memberships.revokeOwner(member, { target, idempotencyKey: "last-revoke" }, call),
  ).rejects.toThrow("conflict");
  await memberships.grantOwner(
    member,
    { target: ownerIdentity, idempotencyKey: "restore-owner" },
    call,
  );
  const leaving = await Promise.allSettled([
    memberships.removeOwner(owner, { target: ownerIdentity, idempotencyKey: "owner-leave" }, call),
    memberships.removeOwner(member, { target, idempotencyKey: "member-leave" }, call),
  ]);
  expect(leaving.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(
    [
      await tenant.can(owner, fixture.testedPermission, call),
      await tenant.can(member, fixture.testedPermission, call),
    ].sort(),
  ).toEqual([false, true]);
}

async function verifyWorkspaceRetirement(
  s: ReturnType<typeof setup>,
  pool: Pool,
  admin: Pool,
  targetToken: string,
  target: { issuer: string; subject: string },
  call: { signal: AbortSignal },
) {
  const f = read("workspace-retirement.json");
  let allowed = false;
  s.options.authorizeWorkspaceRetirement = async () => allowed;
  s.options.authorizeWorkspaceLifecycle = async () => true;
  const runtime = await createHeimdall(
    JSON.stringify(s.config),
    JSON.stringify(s.manifest),
    s.options,
    call,
  );
  const actor = await runtime.tokens.verify(raw, call);
  const member = await runtime.tokens.verify(targetToken, call);
  const create = { name: "Retirement", idempotencyKey: "retire-workspace-create" };
  const created = await runtime.onboarding!.create(actor, create, call);
  const other = await runtime.onboarding!.create(
    actor,
    { ...create, idempotencyKey: "retirement-neighbor" },
    call,
  );
  const tenant = runtime.tenant(created.workspaceId);
  const members = tenant.memberships!;
  const retire = () => tenant.retire!(actor, { idempotencyKey: "retire" }, call);
  await members.add(actor, { target, roles: [f.memberRole], idempotencyKey: "member" }, call);
  await expect(retire()).rejects.toThrow("forbidden");
  allowed = true;
  await expect(tenant.retire!(member, { idempotencyKey: "retire" }, call)).rejects.toThrow(
    "forbidden",
  );

  async function provider(path: string, body: object) {
    const result = await s.realFetch(
      `${s.config.openfga.url}/stores/${s.config.openfga.storeId}${path}`,
      {
        method: "POST",
        signal: call.signal,
        headers: {
          authorization: "Bearer " + process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    expect(result.ok).toBe(true);
    return result.json();
  }
  const object = "workspace:" + created.workspaceId;
  const list = async () =>
    (
      await provider("/read", {
        tuple_key: { object },
        consistency: "HIGHER_CONSISTENCY",
        page_size: 100,
      })
    ).tuples;
  await provider("/write", {
    authorization_model_id: s.config.openfga.modelId,
    writes: {
      tuple_keys: Array.from({ length: f.extraMembers }, (_, index) => ({
        user: encodeIdentity(actor.issuer, "retirement-probe-" + index),
        object,
        relation: "member",
      })),
    },
  });
  const total = (await list()).length;
  expect(total).toBeGreaterThan(f.batchSize * 2);
  // Retirement can also begin from a suspended workspace with no outstanding mutations.
  await tenant.suspend!(actor, call);
  const previousWrites = s.fga.writes;
  s.fga.fault = f.fault;
  const pending = await retire();
  expect(pending).toMatchObject({ status: "pending", reason: "recovery_required" });
  expect(await retire()).toEqual(pending);
  expect(s.fga.writes - previousWrites).toBe(1);
  expect((await list()).length).toBe(total - f.batchSize);
  await expect(tenant.resume!(actor, call)).rejects.toThrow("conflict");
  await expect(
    members.remove(actor, { target, idempotencyKey: "while-retiring" }, call),
  ).rejects.toThrow("forbidden");
  expect(await tenant.can(actor, f.permission, call)).toBe(false);
  expect(await runtime.tenant(other.workspaceId).can(actor, f.permission, call)).toBe(true);
  s.fga.fault = "none";
  const row = await admin.query(
    "SELECT generation FROM heimdall_managed.operations WHERE operation_id=$1",
    [pending.operationId],
  );
  const recover = (
    verifyQuiescence: Parameters<typeof recoverWorkspaceRetirement>[3]["verifyQuiescence"],
  ) =>
    recoverWorkspaceRetirement(
      pool,
      JSON.stringify(s.config),
      JSON.stringify(s.manifest),
      {
        operationId: pending.operationId,
        expectedGeneration: Number(row.rows[0].generation),
        policyVersion: "p1",
        initiatingActor: { issuer: actor.issuer, subject: actor.subject },
        recoveryToken: process.env.HEIMDALL_TEST_PINNED_OPENFGA_KEY!,
        auditSinks: ["siem"],
        verifyQuiescence,
      },
      call.signal,
    );
  await expect(recover(async () => null)).rejects.toThrow("forbidden");
  const retired = await recover(async (scope) =>
    scope.kind === "retire_workspace" && scope.workspaceId === created.workspaceId
      ? { operatorId: "operator", evidenceId: "retirement-drain" }
      : null,
  );
  expect(retired).toEqual({
    operationId: pending.operationId,
    workspaceId: pending.workspaceId,
    status: "retired",
  });
  expect(await retire()).toEqual(retired);
  expect(s.fga.writes - previousWrites).toBe(Math.ceil(total / f.batchSize));
  expect(await list()).toEqual([]);
  const ws = await admin.query(
    `SELECT lifecycle, mutation_blocked,
    (SELECT count(*)::int FROM heimdall_managed.membership_candidates c
      WHERE (c.product_id,c.environment,c.workspace_id) = (w.product_id,w.environment,w.workspace_id)) AS candidates
    FROM heimdall_managed.workspaces w WHERE product_id=$1 AND environment=$2 AND workspace_id=$3`,
    [s.config.productId, s.config.environment, created.workspaceId],
  );
  expect(ws.rows).toEqual([{ lifecycle: "tombstoned", mutation_blocked: false, candidates: 0 }]);
  const events = await admin.query(
    `SELECT event->>'payload' AS payload FROM heimdall.audit_events
    WHERE product_id=$1 AND environment=$2 AND strpos(convert_from(decode(translate(event->>'payload','-_','+/') ||
      repeat('=',(4-length(event->>'payload')%4)%4),'base64'),'UTF8'),$3)>0`,
    [s.config.productId, s.config.environment, retired.operationId],
  );
  const kinds = events.rows
    .map(({ payload }) => JSON.parse(Buffer.from(payload, "base64url").toString("utf8")))
    .filter((event) => event.operationId === retired.operationId)
    .map((event) => event.eventType + ":" + event.outcome);
  expect(kinds.sort()).toEqual([
    "heimdall.recovery.completed:succeeded",
    "heimdall.workspace.retirement.attempt:attempted",
    "heimdall.workspace.retirement.completed:outcome_unknown",
    "heimdall.workspace.retirement.completed:succeeded",
    "heimdall.workspace.retirement.completed:succeeded",
    "heimdall.workspace.retirement.intent:requested",
  ]);
  const discovery = runtime.createWorkspaceDiscovery({
    activeKeyId: "cursor",
    keys: { cursor: Buffer.alloc(32, 3) },
  });
  expect((await discovery.list(actor, call)).items.map(({ id }) => id)).not.toContain(
    created.workspaceId,
  );
  await expect(tenant.resume!(actor, call)).rejects.toThrow("conflict");
  await expect(tenant.retire!(actor, { idempotencyKey: "new-key" }, call)).rejects.toThrow(
    "forbidden",
  );
  expect(await runtime.onboarding!.create(actor, create, call)).toEqual(created);
  expect(await tenant.can(actor, f.permission, call)).toBe(false);
  await expect(
    admin.query(
      `INSERT INTO heimdall_managed.workspaces
    (product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at)
    VALUES ($1,$2,$3,'reuse','active',false,0,0)`,
      [s.config.productId, s.config.environment, created.workspaceId],
    ),
  ).rejects.toMatchObject({ code: "23505" });
}

test("managed member directories authorize each page and keep enrichment scoped", async () => {
  const fixture = read("membership-directory.json");
  const s = setup("", "directory-ts");
  const graphURL = process.env.HEIMDALL_TEST_MEMBER_DIRECTORY_OPENFGA;
  const graphKey = process.env.HEIMDALL_TEST_MEMBER_DIRECTORY_OPENFGA_KEY ?? "fixture-key";
  const graphCall = (path: string, input: unknown, signal?: AbortSignal | null) =>
    s.realFetch(graphURL + path, {
      method: "POST",
      headers: { authorization: "Bearer " + graphKey, "content-type": "application/json" },
      ...(signal ? { signal } : {}),
      body: JSON.stringify(input),
    });
  if (graphURL) {
    const store = await graphCall("/stores", { name: "membership-directory-ts" });
    assert.equal(store.status, 201);
    const { id: storeId } = await store.json();
    const model = await graphCall("/stores/" + storeId + "/authorization-models", s.artifact.model);
    assert.equal(model.status, 201);
    const { authorization_model_id: modelId } = await model.json();
    s.config.openfga = { url: graphURL, storeId, modelId };
    s.config.transportProfile = "loopback";
    s.manifest.clients.web = { ...s.manifest.clients.web, transportProfile: "loopback" };
    s.options.credentials.openfgaKey = async () => graphKey;
  }
  const store = "/stores/" + s.config.openfga.storeId;
  type Tuple = { user: string; relation: string; object: string };
  const relation = (role: string) => s.artifact.roles[role]!.assignment;
  const tuple = (
    subject: string,
    relationName: string,
    workspace = fixture.workspaceId,
    issuer = s.config.issuer,
  ): Tuple => ({
    user: encodeIdentity(issuer, subject),
    relation: relationName,
    object: "workspace:" + workspace,
  });
  const tuples: Tuple[] = [
    tuple(fixture.reader, "member"),
    tuple(fixture.reader, relation("admin")),
    tuple(fixture.reader, relation("owner")),
    tuple(fixture.secondReader, "member"),
    tuple(fixture.secondReader, relation("admin")),
    tuple(fixture.secondReader, relation("approver")),
    tuple(fixture.agent, "member"),
    tuple(fixture.agent, relation("viewer")),
    tuple(fixture.ownerWithoutMemberTuple, relation("owner")),
    tuple("foreign", "member", fixture.workspaceId, fixture.foreignIssuer),
    tuple("sibling-only", "member", fixture.siblingWorkspaceId),
    tuple(fixture.reader, "member", fixture.siblingWorkspaceId),
    tuple(fixture.reader, relation("owner"), fixture.siblingWorkspaceId),
    tuple("stale-role", relation("viewer")),
  ];
  if (graphURL) {
    const result = await graphCall(store + "/write", {
      authorization_model_id: s.config.openfga.modelId,
      writes: { tuple_keys: tuples },
    });
    assert.equal(result.status, 200);
  }
  const remove = async (target: Tuple) => {
    if (graphURL) {
      const reply = await graphCall(store + "/write", {
        authorization_model_id: s.config.openfga.modelId,
        deletes: { tuple_keys: [target] },
      });
      assert.equal(reply.status, 200);
    }
    const index = tuples.findIndex((current) => JSON.stringify(current) === JSON.stringify(target));
    expect(index).toBeGreaterThanOrEqual(0);
    tuples.splice(index, 1);
  };
  const provider = globalThis.fetch;
  let profileReads = 0;
  let graphReads = 0;
  let profileFault = false;
  let graphFault = false;
  let kindFault = false;
  let blocked = false;
  let strictSSO = false;
  let revoked = false;
  let auditFault = false;
  const profileToken = "directory-profile-test-token";
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (
      url.pathname.startsWith("/v2/users/") &&
      new Headers(init?.headers).get("authorization") === "Bearer " + profileToken
    ) {
      profileReads++;
      const subject = url.pathname.split("/").at(-1)!;
      if (profileFault) return new Response(null, { status: 503 });
      const name = fixture.expected[subject]?.displayName;
      if (name === undefined) return new Response(null, { status: 404 });
      return Response.json({
        user: {
          userId: subject,
          human: { profile: { displayName: name } },
          email: "never-expose@example.test",
          details: { resourceOwner: "never-expose-org" },
        },
      });
    }
    if (!url.pathname.startsWith("/stores/")) return provider(input, init);
    graphReads++;
    if (graphFault && url.pathname.endsWith("/read")) return new Response(null, { status: 503 });
    if (graphURL) {
      return url.pathname.endsWith("/authorization-models/" + s.config.openfga.modelId)
        ? s.realFetch(url, init)
        : graphCall(url.pathname, JSON.parse(String(init?.body)), init?.signal);
    }
    if (url.pathname.endsWith("/read")) {
      const {
        tuple_key: key,
        consistency,
        page_size,
        continuation_token,
      } = JSON.parse(String(init?.body));
      assert.equal(consistency, "HIGHER_CONSISTENCY");
      const matches = tuples.filter(
        (row) =>
          row.object === key.object &&
          (!key.user || key.user === row.user) &&
          (!key.relation || key.relation === row.relation),
      );
      const offset = Number(continuation_token ?? 0);
      const next = offset + page_size;
      return Response.json({
        tuples: matches.slice(offset, next).map((key) => ({ key })),
        continuation_token: next < matches.length ? String(next) : "",
      });
    }
    if (url.pathname.endsWith("/check")) {
      const {
        tuple_key: key,
        consistency,
        authorization_model_id,
      } = JSON.parse(String(init?.body));
      assert.equal(consistency, "HIGHER_CONSISTENCY");
      assert.equal(authorization_model_id, s.config.openfga.modelId);
      const grants = tuples.filter((row) => row.object === key.object && row.user === key.user);
      const permission = Object.keys(s.artifact.permissions).find(
        (name) => s.artifact.permissions[name] === key.relation,
      );
      const allowed =
        grants.some((row) => row.relation === "member") &&
        Object.keys(s.artifact.roles).some(
          (role) =>
            s.manifest.roles[role].includes(permission) &&
            grants.some((row) => row.relation === relation(role)),
        );
      return Response.json({ allowed });
    }
    return provider(input, init);
  });

  const pool = new Pool();
  try {
    s.options.storage.environment = s.config.environment;
    s.options.storage.managed = {
      allows: async () => !blocked,
      workspace: async (id) => ({
        productId: "ledger",
        environment: s.config.environment,
        workspaceId: id,
        schemaVersion: 1,
        name: id,
        revision: "1",
        lifecycle: "active",
        mutationBlocked: blocked,
        createdAt: 1,
        updatedAt: 1,
      }),
      operations: (binding) => new OperationRecords(pool, binding, []),
      source: () => {
        throw new Error("the directory reads from OpenFGA");
      },
    };
    s.options.storage.identity.check = async () => revoked;
    s.options.tenantSSOPolicy = async (tenant) =>
      strictSSO && tenant === fixture.workspaceId
        ? {
            organizationId: "north-org",
            providerId: "north-sso",
            policyVersion: "p2",
            protocol: "saml",
            maxAgeMs: 60_000,
          }
        : null;
    const append = s.options.storage.appendAudit;
    s.options.storage.appendAudit = async (event, signal) => {
      if (auditFault && event.outcome === "allow") throw new Error("audit outage");
      return append(event, signal);
    };
    s.options.membershipDirectory = {
      permission: fixture.permission,
      activeKeyId: "directory",
      keys: { directory: Buffer.alloc(32, 7) },
      resolveKind: async (id) => {
        if (kindFault) throw new Error("registration unavailable");
        return id.subject === fixture.agent ? "agent" : "human";
      },
      zitadel: {
        displayNamePermission: fixture.displayNamePermission,
        token: async (scope) => {
          expect(scope).toEqual({
            productId: "ledger",
            environment: s.config.environment,
            workspaceId: fixture.workspaceId,
          });
          return profileToken;
        },
      },
    };
    const signal = new AbortController().signal;
    const open = (policy = "p1") =>
      createHeimdall(
        JSON.stringify(s.config),
        JSON.stringify(s.manifest),
        { ...s.options, policyVersion: policy },
        { signal },
      );
    const runtime = await open();
    const readerBearer = s.issue(fixture.reader);
    const reader = await runtime.tokens.verify(readerBearer, { signal });
    const other = await runtime.tokens.verify(s.issue(fixture.secondReader), { signal });
    const directory = runtime.tenant(fixture.workspaceId).memberships!;
    const plain = { limit: fixture.limit, signal };
    const enriched = { ...plain, include: ["displayName"] as const };

    const walk = async (query: typeof plain | typeof enriched) => {
      const seen = new Map<string, unknown>();
      let cursor = "";
      let continuedFromEmpty = false;
      for (let step = 0; step < 20; step++) {
        const page = await directory.list(reader, { ...query, cursor });
        expect(Object.keys(page).sort()).toEqual(["items", "nextCursor"]);
        expect(page.items.length).toBeLessThanOrEqual(fixture.limit);
        for (const item of page.items) {
          const identity = decodeIdentity(item.principal);
          expect(identity.issuer).toBe(s.config.issuer);
          expect(seen.has(identity.subject)).toBe(false);
          const expectedName =
            "include" in query ? fixture.expected[identity.subject]?.displayName : undefined;
          expect(item).toEqual({
            principal: item.principal,
            kind: fixture.expected[identity.subject]?.kind,
            status: "active",
            directRoles: fixture.expected[identity.subject]?.roles,
            ...(expectedName === undefined ? {} : { displayName: expectedName }),
          });
          seen.set(identity.subject, item);
        }
        if (!page.nextCursor) break;
        if (!page.items.length) continuedFromEmpty = true;
        expect(page.nextCursor).not.toContain(s.config.openfga.modelId);
        cursor = page.nextCursor;
      }
      expect([...seen.keys()].sort()).toEqual(Object.keys(fixture.expected).sort());
      expect(continuedFromEmpty).toBe(true);
    };
    await walk(plain);
    expect(profileReads).toBe(0);
    await walk(enriched);
    expect(profileReads).toBe(3);
    const initial = await directory.list(reader, enriched);
    const cursor = initial.nextCursor!;
    expect(cursor).toBeTruthy();
    const failure = (code: string) => expect.objectContaining({ code });
    const beforeFailures = profileReads;
    await expect(directory.list(other, { ...enriched, cursor })).rejects.toEqual(
      failure(fixture.errors.copiedCursor),
    );
    await expect(
      runtime.tenant(fixture.siblingWorkspaceId).memberships!.list(reader, { ...enriched, cursor }),
    ).rejects.toEqual(failure(fixture.errors.differentScope));
    await expect(directory.list(reader, { ...plain, cursor })).rejects.toEqual(
      failure(fixture.errors.changedFields),
    );
    await expect(directory.list(reader, { ...enriched, cursor, limit: 2 })).rejects.toEqual(
      failure(fixture.errors.changedLimit),
    );
    await expect(
      directory.list(reader, { ...enriched, cursor: cursor.slice(0, -2) + "!!" }),
    ).rejects.toEqual(failure(fixture.errors.tamperedCursor));
    const nextRuntime = await open("p2");
    const nextReader = await nextRuntime.tokens.verify(readerBearer, { signal });
    await expect(
      nextRuntime
        .tenant(fixture.workspaceId)
        .memberships!.list(nextReader, { ...enriched, cursor }),
    ).rejects.toEqual(failure(fixture.errors.changedPolicy));
    vi.mocked(Date.now).mockReturnValue(token.now + 900_000);
    const refreshedReader = await runtime.tokens.verify(readerBearer, { signal });
    await expect(directory.list(refreshedReader, { ...enriched, cursor })).rejects.toEqual(
      failure(fixture.errors.expiredCursor),
    );
    vi.mocked(Date.now).mockReturnValue(token.now);
    expect(profileReads).toBe(beforeFailures);

    revoked = true;
    await expect(directory.list(reader, { ...enriched, cursor })).rejects.toEqual(
      failure(fixture.errors.revokedIdentity),
    );
    revoked = false;
    strictSSO = true;
    const beforeSSO = graphReads;
    await expect(directory.list(reader, { ...enriched, cursor })).rejects.toEqual(
      failure(fixture.errors.newSSOPolicy),
    );
    expect(graphReads).toBe(beforeSSO);
    strictSSO = false;
    blocked = true;
    const calls = graphReads;
    await expect(directory.list(reader, { ...enriched, cursor })).rejects.toEqual(
      failure(fixture.errors.blockedWorkspace),
    );
    expect(graphReads).toBe(calls);
    blocked = false;
    graphFault = true;
    await expect(directory.list(reader, plain)).rejects.toEqual(
      failure(fixture.errors.graphOutage),
    );
    graphFault = false;
    kindFault = true;
    await expect(directory.list(reader, plain)).rejects.toEqual(failure(fixture.errors.noKind));
    kindFault = false;
    expect(profileReads).toBe(beforeFailures);
    profileFault = true;
    await expect(directory.list(reader, enriched)).rejects.toEqual(
      failure(fixture.errors.profileOutage),
    );
    profileFault = false;
    auditFault = true;
    await expect(directory.list(reader, plain)).rejects.toEqual(
      failure(fixture.errors.auditOutage),
    );
    auditFault = false;
    await expect(directory.list(reader, { ...plain, signal: AbortSignal.abort() })).rejects.toEqual(
      failure(fixture.errors.cancelled),
    );

    await remove(tuple(fixture.reader, relation("owner")));
    const beforeDenied = profileReads;
    await expect(directory.list(reader, { ...enriched, cursor })).rejects.toEqual(
      failure(fixture.errors.profileDenied),
    );
    await expect(directory.list(reader, plain)).resolves.toMatchObject({
      items: expect.any(Array),
    });
    await remove(tuple(fixture.reader, "member"));
    await expect(directory.list(reader, { ...enriched, cursor })).rejects.toEqual(
      failure(fixture.errors.directoryDenied),
    );
    expect(profileReads).toBe(beforeDenied);
    const receipts = s.events.filter((event) => event.action === "membership.list");
    expect(receipts.map((event) => event.outcome)).toEqual(
      expect.arrayContaining(["requested", "allow", "deny", "invalid", "unavailable"]),
    );
    expect(receipts.every((event) => JSON.stringify(event.attributes) === "{}")).toBe(true);
  } finally {
    await pool.end();
  }
}, 30_000);

const snapshot = read("permission-snapshot-v1.json") as {
  permissions: string[];
  requested: string[];
  allowed: string[];
  chunks: number[];
  batchSize: number;
};
const expectedSnapshot = snapshot.requested.map((permission) => ({
  permission,
  allowed: snapshot.allowed.includes(permission),
}));

test("permission snapshots preserve action order, scope, item receipts and individual parity", async () => {
  const s = setup("snapshots");
  const call = { signal: new AbortController().signal };
  const auth = await createHeimdall(
    JSON.stringify(s.config),
    JSON.stringify(s.manifest),
    { ...s.options, permissionBatchSize: snapshot.batchSize },
    call,
  );
  const actor = await auth.tokens.verify(raw, call);
  const tenant = auth.tenant("acme");
  const started = s.events.length;
  const actions = snapshot.requested.slice();
  const pending = tenant.checkPermissions(actor, actions, call);
  actions.fill("invoice.approve");
  expect(await pending).toEqual(expectedSnapshot);
  expect(s.order.filter((r) => r.startsWith("batch."))).toEqual(
    snapshot.chunks.map((n) => "batch." + n),
  );
  const events = s.events.slice(started);
  expect(events).toHaveLength(82);
  const items = events.filter((e) => e.parentDecisionId === events[0]?.decisionId);
  expect(items).toHaveLength(80);
  expect(new Set(items.map((e) => e.decisionId)).size).toBe(40);
  expect(
    items
      .filter((e) => e.outcome !== "requested")
      .map((e) => ({ permission: e.permission, allowed: e.outcome === "allow" })),
  ).toEqual(expectedSnapshot);
  expect(await tenant.permissions(actor, call)).toEqual(snapshot.allowed);
  expect(await auth.tenant("missing").permissions(actor, call)).toEqual([]);
  for (const { permission, allowed } of expectedSnapshot)
    expect(await tenant.can(actor, permission, call)).toBe(allowed);
  const before = s.order.length;
  expect(await tenant.checkPermissions(actor, [], call)).toEqual([]);
  for (const names of [
    ["bogus"],
    ["invoice.read", "invoice.read"],
    Array<string>(257).fill("invoice.read"),
  ])
    await expect(tenant.checkPermissions(actor, names, call)).rejects.toMatchObject({
      code: "invalid_argument",
    });
  await expect(tenant.checkPermissions({ ...actor }, [], call)).rejects.toMatchObject({
    code: "unauthenticated",
  });
  expect(s.order.length).toBe(before);
});

test.each([
  { fault: "none", code: "ok", graph: 6, completed: 40, unavailable: 0, cancelled: 0 },
  { fault: "second", code: "unavailable", graph: 2, completed: 7, unavailable: 33, cancelled: 0 },
  { fault: "cancelled", code: "cancelled", graph: 1, completed: 7, unavailable: 0, cancelled: 33 },
  {
    fault: "bad-request-receipt",
    code: "audit_unavailable",
    graph: 0,
    completed: 0,
    unavailable: 0,
    cancelled: 0,
  },
  {
    fault: "bad-completion-receipt",
    code: "audit_unavailable",
    graph: 6,
    completed: 40,
    unavailable: 0,
    cancelled: 0,
  },
])(
  "permission snapshots batch child receipts with $fault",
  async ({ fault, code, graph, completed, unavailable, cancelled }) => {
    const s = setup("snapshots");
    s.fga.fault = fault;
    s.options.storage.managed = {
      source: () => ({ scan: async () => ({ exhausted: true, items: [] }) }),
      allows: async () => true,
      workspace: async (workspaceId) => ({
        schemaVersion: 1,
        productId: "ledger",
        environment: "production",
        workspaceId,
        name: "acme",
        lifecycle: "active",
        createdAt: 1,
        updatedAt: 1,
        mutationBlocked: false,
        revision: "23",
      }),
    };
    const controller = new AbortController();
    const originalFetch = globalThis.fetch;
    let dispatches = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/batch-check") && ++dispatches === 2 && fault === "cancelled") {
        controller.abort();
        throw new Error("graph call cancelled");
      }
      return originalFetch(input, init);
    });
    const groups: (readonly Record<string, unknown>[])[] = [];
    const finalizeSignals: boolean[] = [];
    s.options.storage.appendAuditBatch = async (events, signal) => {
      const phase = events[0]?.outcome === "requested" ? "request" : "completion";
      groups.push(events);
      finalizeSignals.push(signal.aborted);
      s.order.push("audit." + phase);
      const receipts = events.map((event) => ({
        productId: String(event.productId),
        environment: String(event.environment),
        eventId: String(event.eventId),
        recordedAt: Number(event.recordedAt),
        payloadDigest: auditDigest(event),
      }));
      if (fault === "bad-" + phase + "-receipt") receipts.reverse();
      return receipts;
    };
    const call = { signal: controller.signal };
    const auth = await createHeimdall(
      JSON.stringify(s.config),
      JSON.stringify(s.manifest),
      { ...s.options, permissionBatchSize: snapshot.batchSize },
      call,
    );
    const actor = await auth.tokens.verify(raw, call);
    const result = await auth
      .tenant("acme")
      .checkPermissions(actor, snapshot.requested, call)
      .catch((error: unknown) => (error instanceof HeimdallError ? error.code : "unknown"));
    expect(result).toEqual(code === "ok" ? expectedSnapshot : code);
    expect(
      s.order.filter((value) => value.startsWith("batch.") || value.startsWith("audit.")),
    ).toEqual([
      "audit.request",
      ...snapshot.chunks.slice(0, graph).map((n) => "batch." + n),
      ...(graph ? ["audit.completion"] : []),
    ]);
    expect(s.events.filter((event) => event.parentDecisionId !== undefined)).toEqual([]);
    expect(groups.map((group) => group.length)).toEqual(graph ? [40, 40] : [40]);
    expect(finalizeSignals).toEqual(graph ? [false, false] : [false]);
    expect(new Set(groups.flat().map((event) => JSON.stringify(event.attributes)))).toEqual(
      new Set(['{"workspaceRevision":"23"}']),
    );
    const terminals = groups[1] ?? [];
    expect(terminals.filter((e) => e.outcome === "allow" || e.outcome === "deny")).toHaveLength(
      completed,
    );
    expect(terminals.filter((e) => e.outcome === "unavailable")).toHaveLength(unavailable);
    expect(terminals.filter((e) => e.outcome === "cancelled")).toHaveLength(cancelled);
    expect(terminals.map((event) => event.decisionId)).toEqual(
      graph ? groups[0]!.map((event) => event.decisionId) : [],
    );
  },
);

test("the Effect service checks a snapshot at each evaluation", async () => {
  const s = setup("snapshots");
  const layer = HeimdallService.layer(
    JSON.stringify(s.config),
    JSON.stringify(s.manifest),
    s.options,
  );
  const program = Effect.gen(function* () {
    const auth = yield* HeimdallService;
    const actor = yield* auth.tokens.verify(raw);
    const tenant = yield* auth.tenant("acme");
    const check = tenant.checkPermissions(actor, snapshot.requested);
    expect(yield* check).toEqual(expectedSnapshot);
    expect(yield* check).toEqual(expectedSnapshot);
    expect(yield* tenant.permissions(actor)).toEqual(snapshot.allowed);
  });
  await Effect.runPromise(Effect.provide(program, layer));
  expect(s.order.filter((r) => r === "batch.40")).toHaveLength(3);
});

test.each(["second", "revision", "audit", "blocked"] as const)(
  "permission snapshots fail closed on %s",
  async (fault) => {
    const s = setup("snapshots");
    s.fga.fault = fault;
    let revision = 1;
    s.options.storage.managed = {
      source() {
        throw new Error("unused");
      },
      allows: async () => true,
      workspace: async (workspaceId) => ({
        schemaVersion: 1,
        productId: "ledger",
        environment: "production",
        workspaceId,
        name: "acme",
        lifecycle: "active",
        createdAt: 1,
        updatedAt: 1,
        mutationBlocked: fault === "blocked",
        revision: String(fault === "revision" ? ++revision : revision),
      }),
    };
    const append = s.options.storage.appendAudit;
    let failed = false;
    s.options.storage.appendAudit = async (e, signal) => {
      if (!failed && fault === "audit" && e.parentDecisionId && e.outcome === "allow") {
        failed = true;
        throw new Error("offline");
      }
      return append(e, signal);
    };
    const call = { signal: new AbortController().signal };
    const auth = await createHeimdall(
      JSON.stringify(s.config),
      JSON.stringify(s.manifest),
      { ...s.options, permissionBatchSize: snapshot.batchSize },
      call,
    );
    const actor = await auth.tokens.verify(raw, call);
    await expect(auth.tenant("acme").permissions(actor, call)).rejects.toMatchObject({
      code: fault === "audit" ? "audit_unavailable" : "unavailable",
    });
    expect(s.events.at(-1)).toMatchObject({ action: "permissions.list", outcome: "unavailable" });
    const completed = s.events.filter(
      (e) => e.parentDecisionId && e.outcome !== "requested" && e.outcome !== "unavailable",
    );
    const counts = { second: 7, revision: 40, blocked: 0, audit: 39 };
    expect(completed).toHaveLength(counts[fault]);
  },
);

test.each([false, true])(
  "legacy guard registration fails on the Promise and Effect surfaces with managed storage %s",
  async (managed) => {
    const state = setup();
    if (managed) {
      state.options.storage.managed = {
        allows: async () => true,
        source: () => ({ scan: async () => ({ exhausted: true, items: [] }) }),
      };
    }
    const config = JSON.stringify(state.config);
    const manifest = JSON.stringify(state.manifest);
    const resolve = vi.fn<Operation<string, string, string>["resolve"]>();
    const execute = vi.fn<Operation<string, string, string>["execute"]>();
    const operation: Operation<string, string, string> = {
      action: "invoice.approve",
      resolve,
      requireAll: () => [{ permission: "invoice.approve" }],
      execute,
    };
    const signal = AbortSignal.timeout(5000);
    const sdk = await createHeimdall(config, manifest, state.options, { signal });
    const actor = await sdk.tokens.verify(raw, { signal });
    expect(actor.kind).toBe("human");
    expect(() => sdk.tenant("north").guard(operation)).toThrow("invalid_argument");
    const disabled = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sdk = yield* makeHeimdall(config, manifest, state.options);
          const actor = yield* sdk.tokens.verify(raw);
          const tenant = yield* sdk.tenant("north");
          return yield* Effect.flip(tenant.guard(operation)(actor, "invoice-42"));
        }),
      ),
    );
    expect(disabled).toMatchObject({ code: "invalid_argument" });
    expect(resolve).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  },
);
