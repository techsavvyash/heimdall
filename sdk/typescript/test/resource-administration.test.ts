import { expect, it, vi } from "vitest";
import type { AuditedAuthentication } from "../src/internal/audited-authentication.js";
import { policyAdministration } from "../src/internal/policy-administration.js";
import { HeimdallError } from "../src/internal/errors.js";
import { encodeIdentity } from "../src/internal/identity-encoding.js";
import type { Store } from "../src/internal/resources/types.js";
import {
  createResourceAdministration,
  type ResourceGrantInput,
  type ResourceInitializeInput,
  type ResourceManagementOptions,
  type ResourceMutationStatus,
  type ResourceRecoveryInput,
  type ResourceRetireInput,
  type ResourceRevokeInput,
} from "../src/resource-administration.js";
import type { Principal } from "../src/runtime.js";

const ref = Object.freeze({ workspaceId: "north", type: "document", id: "record" });
const actor = Object.freeze({}) as Principal;
const other = Object.freeze({}) as Principal;
const user = encodeIdentity("https://issuer.example", "author");
const signal = new AbortController().signal;
const scope = {
  productId: "ledger",
  environment: "test",
  storeId: "store",
  modelId: "model",
  modelHash: "a".repeat(64),
  manifestVersion: 1,
};
const settings: ResourceManagementOptions = {
  lookup: async () => "first",
  creatorRelations: { document: "creator" },
  authorizeLifecycle: async () => true,
  authorizeRecovery: async () => true,
  verifyQuiescence: async () => true,
};

it("requires a verified Principal bound to each requested workspace and action", async () => {
  const store: Store = {
    ready: vi.fn<Store["ready"]>(),
    gate: vi.fn<Store["gate"]>(),
    incarnation: vi.fn<Store["incarnation"]>(),
    businessId: vi.fn<Store["businessId"]>(),
    assignment: vi.fn<Store["assignment"]>(),
    find: vi.fn<Store["find"]>(),
    reserve: vi.fn<Store["reserve"]>(),
    confirm: vi.fn<Store["confirm"]>(),
    complete: vi.fn<Store["complete"]>(),
  };
  const calls: string[][] = [];
  const admin = createResourceAdministration(
    {
      scope,
      store,
      lookup: settings.lookup,
      verifyQuiescence: settings.verifyQuiescence!,
      graph: { has: async () => false, check: async () => false, async write() {} },
      definition: () => ({ graphType: "resource_document", relations: {} }),
      generation: async () => 1,
      member: async () => true,
    },
    {
      async verify(candidate, workspace, action) {
        expect(candidate).toBe(other);
        calls.push([workspace, action]);
        throw new HeimdallError("unauthenticated");
      },
      async verifyRecovery(candidate, target) {
        expect(candidate).toBe(other);
        calls.push([target.workspaceId, "recover"]);
        throw new HeimdallError("unauthenticated");
      },
      authorize: async () => true,
      async audit() {},
    },
  );
  const retire: ResourceRetireInput = { incarnation: "first", idempotencyKey: "test" };
  const initialize: ResourceInitializeInput = { ...retire, expiresAt: 500 };
  const revoke: ResourceRevokeInput = { ...retire, relation: "editor" };
  const grant: ResourceGrantInput = {
    ...revoke,
    target: { issuer: "https://issuer.example", subject: "other" },
  };
  const recover: ResourceRecoveryInput = { operationId: "b".repeat(64), proof: "proof" };
  const resource = admin.forResource(ref);
  const operations: Promise<ResourceMutationStatus>[] = [
    resource.initialize(other, initialize, { signal }),
    resource.grant(other, grant, { signal }),
    resource.revoke(other, revoke, { signal }),
    resource.retire(other, retire, { signal }),
    admin.recover!("north", other, recover, { signal }),
  ];
  for (const operation of operations)
    await expect(operation).rejects.toMatchObject({ code: "unauthenticated" });
  expect(calls).toEqual(
    ["initialize", "grant", "revoke", "retire", "recover"].map((action) => ["north", action]),
  );
  expect(store.find).not.toHaveBeenCalled();
  expect(store.reserve).not.toHaveBeenCalled();
});

it("passes the verified caller through authorization and durable audit", async () => {
  const tuples = new Set<string>();
  const stages: string[] = [];
  const store: Store = {
    async ready() {},
    gate: async () => ({ lifecycle: "active", blocked: false, revision: "1" }),
    incarnation: async () => null,
    businessId: async () => null,
    assignment: async () => null,
    find: async () => null,
    async reserve(_scope, _revision, operationId, requestDigest, command) {
      expect(command.actor).toBe(user);
      stages.push("dispatch");
      return {
        claimed: true,
        operation: { operationId, requestDigest, gateRevision: "2", state: "dispatching", command },
      };
    },
    async confirm() {
      stages.push("confirmation");
    },
    async complete() {
      stages.push("complete");
    },
  };
  const admin = createResourceAdministration(
    {
      scope,
      store,
      lookup: settings.lookup,
      verifyQuiescence: settings.verifyQuiescence!,
      graph: {
        has: async (tuple) => tuples.has(JSON.stringify(tuple)),
        check: async () => false,
        async write(writes) {
          for (const tuple of writes) tuples.add(JSON.stringify(tuple));
        },
      },
      definition: () => ({
        graphType: "resource_document",
        creatorRelation: "creator",
        relations: { creator: { assignment: "r_0", kind: "user", manage: "manage" } },
      }),
      generation: async () => 1,
      member: async () => true,
    },
    {
      async verify(candidate, workspace, action) {
        expect(candidate).toBe(actor);
        expect([workspace, action]).toEqual(["north", "initialize"]);
        return user;
      },
      async authorize(candidate, command) {
        expect(candidate).toBe(actor);
        expect(command.actor).toBe(user);
        stages.push("authorization");
        return true;
      },
      async audit(candidate, event) {
        expect(candidate).toBe(actor);
        expect(event.actor).toBe(user);
        stages.push(event.stage);
      },
    },
  );
  const result = await admin
    .forResource(ref)
    .initialize(actor, { incarnation: "first", idempotencyKey: "create" }, { signal });
  expect(result.status).toBe("confirmed");
  expect(stages).toEqual([
    "authorization",
    "intent",
    "dispatch",
    "confirmation",
    "completion",
    "complete",
  ]);
});

it.each(["refused", "dependency", "cancelled", "authorized"] as const)(
  "checks %s maintenance authorization before reading the private operation",
  async (scenario) => {
    const caller = new AbortController();
    const operation = { operationId: "b".repeat(64), proof: "proof" };
    const calls: string[] = [];
    const store: Store = {
      ready: vi.fn<Store["ready"]>(),
      gate: vi.fn<Store["gate"]>(),
      incarnation: vi.fn<Store["incarnation"]>(),
      businessId: vi.fn<Store["businessId"]>(),
      assignment: vi.fn<Store["assignment"]>(),
      find: vi.fn<Store["find"]>(async () => {
        calls.push("operation lookup");
        return null;
      }),
      reserve: vi.fn<Store["reserve"]>(),
      confirm: vi.fn<Store["confirm"]>(),
      complete: vi.fn<Store["complete"]>(),
    };
    const verifyQuiescence = vi.fn<NonNullable<ResourceManagementOptions["verifyQuiescence"]>>();
    const admin = createResourceAdministration(
      {
        scope,
        store,
        lookup: settings.lookup,
        verifyQuiescence,
        graph: { has: async () => false, check: async () => false, async write() {} },
        definition: () => ({ graphType: "resource_document", relations: {} }),
        generation: async () => 1,
        member: async () => true,
      },
      {
        verify: async () => {
          throw new Error("generic verifier bypassed recovery policy");
        },
        async verifyRecovery(candidate, target, signal) {
          expect(candidate).toBe(actor);
          expect(target).toEqual({ workspaceId: "north", operationId: operation.operationId });
          expect(Object.isFrozen(target)).toBe(true);
          expect(signal).toBe(caller.signal);
          calls.push("maintenance authorization");
          if (scenario === "refused") throw new HeimdallError("forbidden");
          if (scenario === "dependency") throw new Error("private provider detail");
          if (scenario === "cancelled") caller.abort();
          return user;
        },
        authorize: async () => false,
        async audit() {},
      },
    );
    await expect(
      admin.recover!(
        "north",
        actor,
        { ...operation, operationId: "invalid" },
        { signal: caller.signal },
      ),
    ).rejects.toThrow("invalid_argument");
    const expected = {
      refused: "forbidden",
      dependency: "unavailable",
      cancelled: "cancelled",
      authorized: "not_found",
    };
    await expect(
      admin.recover!("north", actor, operation, { signal: caller.signal }),
    ).rejects.toMatchObject({ code: expected[scenario], message: expected[scenario] });
    expect(calls).toEqual(
      scenario === "authorized"
        ? ["maintenance authorization", "operation lookup"]
        : ["maintenance authorization"],
    );
    expect(store.gate).not.toHaveBeenCalled();
    expect(verifyQuiescence).not.toHaveBeenCalled();
  },
);

it("evaluates maintenance policy inside the same audited client and membership check", async () => {
  const trusted = Object.freeze({
    kind: "human",
    issuer: "https://issuer.example",
    subject: "author",
    clientId: "operator-client",
  }) as Principal;
  let allowedClient = false;
  let liveMember = false;
  const calls: string[] = [];
  const checkPermission = vi.fn<AuditedAuthentication["checkPermission"]>(
    async (candidate, workspace, action, _, __, evaluate, signal) => {
      expect(candidate).toBe(trusted);
      expect([workspace, action]).toEqual(["north", "resource.recover"]);
      calls.push("audit and client check");
      const allowed = allowedClient && (await evaluate(signal, "decision"));
      calls.push("audit outcome");
      return allowed;
    },
  );
  const policy = policyAdministration({
    ...scope,
    issuer: trusted.issuer,
    policyVersion: "v1",
    auth: { checkPermission } as unknown as AuditedAuthentication,
    append: vi.fn<Parameters<typeof policyAdministration>[0]["append"]>(),
    model: {
      checkMembership: async (identity, workspace) => {
        expect([identity, workspace]).toEqual([user, "north"]);
        calls.push("live membership");
        return liveMember;
      },
    },
  });
  const authorize = async (operation: AbortSignal) => {
    expect(operation.aborted).toBe(false);
    calls.push("operator policy");
    return true;
  };
  await expect(
    policy.verify(trusted, "north", "resource.recover", signal, authorize),
  ).rejects.toThrow("forbidden");
  allowedClient = true;
  await expect(
    policy.verify(trusted, "north", "resource.recover", signal, authorize),
  ).rejects.toThrow("forbidden");
  liveMember = true;
  await expect(
    policy.verify(trusted, "north", "resource.recover", signal, authorize),
  ).resolves.toBe(user);
  expect(calls).toEqual([
    "audit and client check",
    "audit outcome",
    "audit and client check",
    "live membership",
    "audit outcome",
    "audit and client check",
    "live membership",
    "operator policy",
    "audit outcome",
  ]);
});
