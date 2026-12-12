import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { expect, expectTypeOf, it, vi } from "vitest";
import {
  makeHeimdall,
  type DecisionActor,
  type EffectGuardedOperation,
  type EffectTenant,
  type Principal,
  type RuntimeOptions,
} from "../src/effect.js";
import {
  createGuard,
  type GuardAuthorize,
  type GuardEvidence,
  type Operation,
} from "../src/guard.js";
import { HeimdallError } from "../src/internal/errors.js";
import type { ResourceMutationStatus } from "../src/resource-administration.js";
import { initializeRuntime, type Resource, type Tenant } from "../src/runtime.js";

vi.mock("../src/runtime.js", () => ({ initializeRuntime: vi.fn<typeof initializeRuntime>() }));

const actor = {} as Principal;
const options = {} as RuntimeOptions;
const scope = { productId: "ledger", environment: "test", workspaceId: "north" };
const person = { kind: "human", issuer: "https://id.example.test", subject: "member" } as const;
const resource = { type: "document", id: "record", incarnation: "record_v2" };
const expiresAt = 1_000;
const now = 500;

type Runtime = Effect.Success<ReturnType<typeof initializeRuntime>>;
type ResourceChecks = ReturnType<ReturnType<Runtime["tenant"]>["resource"]>;
type Mutations = Pick<Resource, "initialize" | "grant" | "revoke" | "retire">;
type Recovery = Pick<Tenant, "recoverResource">;
type ProductInput = { documentId: string };
type Delivery = { body: string };
type Result = { deliveryId: string };

const delivered: Result = { deliveryId: "product-receipt" };

function authorize(currentTime: () => number = () => now): GuardAuthorize {
  return async (_actor, _request, evaluate, signal) => {
    await evaluate({
      signal,
      now: currentTime,
      authenticatedAt: now - 5,
      identity: { actor: person, authority: person, mode: "independent" },
      check: async () => ({ allowed: true }),
    });
    return true;
  };
}

function guard(authorization = authorize()): Tenant["guard"] {
  return (operation) => createGuard(scope, operation, authorization);
}

function operation(
  execute: Operation<ProductInput, Delivery, Result>["execute"] = async () => delivered,
) {
  const resolve = vi.fn<Operation<ProductInput, Delivery, Result>["resolve"]>((input) => ({
    effect: {
      connectionId: "connection",
      connectionGeneration: 1,
      accountId: "account",
      destinationId: "destination",
      contentDigest: "b".repeat(64),
      resource: { ...resource, id: input.documentId },
    },
    delivery: { body: "content" },
  }));
  return {
    action: "document.publish",
    resolve,
    requireAll: () => [{ permission: "document.publish" }],
    execute,
  } satisfies Operation<ProductInput, Delivery, Result>;
}

function mockTenant({
  checks,
  mutations,
  recovery,
  register,
}: {
  checks?: ResourceChecks;
  mutations?: Mutations;
  recovery?: Recovery;
  register?: Tenant["guard"];
} = {}) {
  const access: ResourceChecks = checks ?? {
    can: () => Effect.succeed(true),
    require: () => Effect.void,
  };
  vi.mocked(initializeRuntime).mockReturnValue(
    Effect.succeed({
      promise: {},
      tenant: () => ({
        promise: {
          guard: register ?? guard(),
          resource: () => mutations ?? {},
          ...recovery,
        },
        resource: () => access,
      }),
    } as unknown as Runtime),
  );
}

function withTenant<A, E>(body: (tenant: EffectTenant) => Effect.Effect<A, E>) {
  return Effect.scoped(
    Effect.gen(function* () {
      const sdk = yield* makeHeimdall("deployment", "manifest", options);
      const tenant = yield* sdk.tenant(scope.workspaceId);
      return yield* body(tenant);
    }),
  );
}

it("lifts scoped resource checks with current conditions and exposes enabled lifecycle operations", async () => {
  let time = expiresAt - 1;
  const input = {
    incarnation: resource.incarnation,
    attributes: { "resource.deadline": expiresAt },
  };
  const can = vi.fn<ResourceChecks["can"]>((_actor, _permission, _signal, conditions) =>
    Effect.sync(() => {
      const deadline = conditions?.attributes?.["resource.deadline"];
      return typeof deadline === "number" && time < deadline;
    }),
  );
  const require = vi.fn<ResourceChecks["require"]>((actor, permission, signal, conditions) =>
    can(actor, permission, signal, conditions).pipe(
      Effect.flatMap((allowed) =>
        allowed ? Effect.void : Effect.fail(new HeimdallError("forbidden")),
      ),
    ),
  );
  const receipt: ResourceMutationStatus = { operationId: "resource-1", status: "confirmed" };
  const initialize = vi.fn<NonNullable<Resource["initialize"]>>(async () => receipt);
  const grant = vi.fn<NonNullable<Resource["grant"]>>(async () => receipt);
  const revoke = vi.fn<NonNullable<Resource["revoke"]>>(async () => receipt);
  const retire = vi.fn<NonNullable<Resource["retire"]>>(async () => receipt);
  const recoverResource = vi.fn<NonNullable<Tenant["recoverResource"]>>(async () => receipt);
  mockTenant({
    checks: { can, require },
    mutations: { initialize, grant, revoke, retire },
    recovery: { recoverResource },
  });
  const lifecycle = { incarnation: resource.incarnation, idempotencyKey: "operation-1" };
  const grantInput = { ...lifecycle, relation: "editor", expiresAt };
  const recovery = { operationId: receipt.operationId, proof: "verified-drain" };
  const program = withTenant((tenant) =>
    Effect.gen(function* () {
      const document = tenant.resource(resource.type, resource.id);
      const check = document.can(actor, "read", input);
      const publish = document.grant!(actor, grantInput);
      expectTypeOf(check).toEqualTypeOf<Effect.Effect<boolean, HeimdallError>>();
      expectTypeOf(publish).toEqualTypeOf<Effect.Effect<ResourceMutationStatus, HeimdallError>>();
      expect(can).not.toHaveBeenCalled();
      expect(grant).not.toHaveBeenCalled();
      expect(yield* check).toBe(true);
      expect(yield* publish).toBe(receipt);
      yield* document.initialize!(actor, { ...lifecycle, expiresAt });
      yield* document.revoke!(actor, { ...lifecycle, relation: "editor" });
      yield* document.retire!(actor, lifecycle);
      yield* tenant.recoverResource!(actor, recovery);
      time = expiresAt;
      expect(yield* check).toBe(false);
      expect(yield* Effect.flip(document.require(actor, "read", input))).toMatchObject({
        code: "forbidden",
      });
    }),
  );
  await Effect.runPromise(program);
  expect(can).toHaveBeenCalledWith(actor, "read", expect.any(AbortSignal), input);
  expect(require).toHaveBeenCalledExactlyOnceWith(actor, "read", expect.any(AbortSignal), input);
  expect(grant).toHaveBeenCalledExactlyOnceWith(actor, grantInput, {
    signal: expect.any(AbortSignal),
  });
  expect(initialize).toHaveBeenCalledExactlyOnceWith(
    actor,
    { ...lifecycle, expiresAt },
    { signal: expect.any(AbortSignal) },
  );
  expect(revoke).toHaveBeenCalledExactlyOnceWith(
    actor,
    { ...lifecycle, relation: "editor" },
    { signal: expect.any(AbortSignal) },
  );
  expect(retire).toHaveBeenCalledExactlyOnceWith(actor, lifecycle, {
    signal: expect.any(AbortSignal),
  });
  expect(recoverResource).toHaveBeenCalledExactlyOnceWith(actor, recovery, {
    signal: expect.any(AbortSignal),
  });
});

it("omits resource mutations and recovery without the managed lifecycle", async () => {
  mockTenant();
  await Effect.runPromise(
    withTenant((tenant) =>
      Effect.sync(() => {
        expect(tenant.recoverResource).toBeUndefined();
        expect(Object.keys(tenant.resource(resource.type, resource.id))).toEqual([
          "can",
          "require",
        ]);
      }),
    ),
  );
});

it("retains the resource operation ID if interruption follows grant dispatch", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const aborted = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  mockTenant({
    mutations: {
      grant: async (_actor, _input, { signal }) => {
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        started.resolve(signal);
        await aborted.promise;
        await settled.promise;
        throw new HeimdallError("outcome_unknown", "resource-unknown");
      },
    },
  });
  const work = Effect.runFork(
    withTenant((tenant) =>
      tenant.resource(resource.type, resource.id).grant!(actor, {
        relation: "editor",
        incarnation: resource.incarnation,
        idempotencyKey: "grant-1",
        expiresAt,
      }),
    ),
  );
  const signal = await started.promise;
  const interrupted = Effect.runPromise(Fiber.interrupt(work));
  await aborted.promise;
  const before = work.pollUnsafe();
  settled.resolve();
  await interrupted;
  expect(signal.aborted).toBe(true);
  expect(before).toBeUndefined();
  const exit = work.pollUnsafe()!;
  expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
  const error = Exit.isFailure(exit)
    ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    : undefined;
  expect(error?.toJSON()).toEqual({ code: "outcome_unknown", operationId: "resource-unknown" });
});

it("captures a guard registration and runs its typed product connector lazily under fresh authorization", async () => {
  let currentTime = now;
  mockTenant({ register: guard(authorize(() => currentTime)) });
  const execute = vi.fn<Operation<ProductInput, Delivery, Result>["execute"]>(
    async () => delivered,
  );
  const registration = { ...operation(execute), recentAuthMaxAgeMs: 10 };
  const input = { documentId: resource.id };
  const request = { operationKey: "post-1" };
  await Effect.runPromise(
    withTenant((tenant) =>
      Effect.gen(function* () {
        const publish = tenant.guard(registration);
        registration.execute = async () => ({ deliveryId: "replacement" });
        const program = publish(actor, input, request);
        expectTypeOf(publish).toEqualTypeOf<EffectGuardedOperation<ProductInput, Result>>();
        expectTypeOf(program).toEqualTypeOf<Effect.Effect<Result, HeimdallError>>();
        expectTypeOf<Parameters<typeof publish>[0]>().toEqualTypeOf<DecisionActor>();
        expect(registration.resolve).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        expect(yield* program).toBe(delivered);
        currentTime += 10;
        expect(yield* Effect.flip(program)).toMatchObject({ code: "unauthenticated" });
      }),
    ),
  );
  expect(registration.resolve).toHaveBeenCalledTimes(2);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("preserves exact product connector errors in the appropriate Effect channel", async () => {
  mockTenant();
  const typed = new HeimdallError("conflict");
  const defect = new Error("delivery rejected");
  await Effect.runPromise(
    withTenant((tenant) =>
      Effect.gen(function* () {
        const input = { documentId: resource.id };
        const fail = tenant.guard(
          operation(async () => {
            throw typed;
          }),
        );
        expect(yield* Effect.flip(fail(actor, input))).toBe(typed);
        const die = tenant.guard(
          operation(async () => {
            throw defect;
          }),
        );
        const exit = yield* Effect.exit(die(actor, input));
        const causes = Exit.isFailure(exit) ? exit.cause.reasons : [];
        expect(causes.find(Cause.isDieReason)?.defect).toBe(defect);
        const validation = tenant.guard({ ...operation(), action: "?" });
        expect(yield* Effect.flip(validation(actor, input))).toMatchObject({
          code: "invalid_argument",
        });
      }),
    ),
  );
});

it("suppresses dispatch for an aborted request and joins an interrupted connector after dispatch", async () => {
  mockTenant();
  const started = Promise.withResolvers<{ signal: AbortSignal; evidence: GuardEvidence }>();
  const aborted = Promise.withResolvers<void>();
  const finalized = Promise.withResolvers<void>();
  const registration = operation(async (_delivery, evidence, signal) => {
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve({ signal, evidence });
    await aborted.promise;
    await finalized.promise;
    throw signal.reason;
  });
  const controller = new AbortController();
  controller.abort();
  const input = { documentId: resource.id };
  const request = { operationKey: "dispatch-1" };
  await Effect.runPromise(
    withTenant((tenant) =>
      Effect.gen(function* () {
        const publish = tenant.guard(registration);
        expect(
          yield* Effect.flip(publish(actor, input, { ...request, signal: controller.signal })),
        ).toMatchObject({ code: "cancelled" });
      }),
    ),
  );
  expect(registration.resolve).not.toHaveBeenCalled();
  const work = Effect.runFork(
    withTenant((tenant) => tenant.guard(registration)(actor, input, request)),
  );
  const { signal, evidence } = await started.promise;
  const interrupted = Effect.runPromise(Fiber.interrupt(work));
  await aborted.promise;
  const before = work.pollUnsafe();
  finalized.resolve();
  await interrupted;
  expect(signal.aborted).toBe(true);
  expect(before).toBeUndefined();
  const exit = work.pollUnsafe()!;
  expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
  const error = Exit.isFailure(exit)
    ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    : undefined;
  expect(error?.toJSON()).toEqual({ code: "outcome_unknown", operationId: evidence.operationId });
});
