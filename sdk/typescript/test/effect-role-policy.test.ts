import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { expect, expectTypeOf, it, vi } from "vitest";
import {
  makeHeimdall,
  type EffectMemberships,
  type EffectRolePolicy,
  type Principal,
  type RuntimeOptions,
} from "../src/effect.js";
import { HeimdallError } from "../src/internal/errors.js";
import type { RolePolicy } from "../src/internal/role-policy.js";
import { initializeRuntime } from "../src/runtime.js";

vi.mock("../src/runtime.js", () => ({ initializeRuntime: vi.fn<typeof initializeRuntime>() }));

const actor = {} as Principal;
const options = {} as RuntimeOptions;
const expectedRevision = 3;
const setInput = {
  role: "editor",
  permission: "document.publish",
  enabled: true,
  expectedRevision,
  idempotencyKey: "set-1",
};
const roleId = "role_example";
const assignmentInput = {
  roleId,
  target: { issuer: "https://id.example.test", subject: "member" },
  expectedRevision,
  idempotencyKey: "assign-1",
};
const confirmed = { status: "confirmed", operationId: "role-op", revision: 4, roleId } as const;
const current = {
  revision: expectedRevision,
  roles: [],
  switches: {},
  allowedCustomPermissions: [],
  customAssignmentRoles: [],
} satisfies Awaited<ReturnType<RolePolicy["read"]>>;
type Runtime = Effect.Success<ReturnType<typeof initializeRuntime>>;
type RoleReceipt = Awaited<ReturnType<RolePolicy["set"]>>;

function mockTenant(rolePolicy?: RolePolicy) {
  const scope = {
    rolePolicy,
    ...(rolePolicy
      ? {
          memberships: {
            assignWorkspaceRole: rolePolicy.assign,
            unassignWorkspaceRole: rolePolicy.unassign,
          },
        }
      : { memberships: {} }),
    retire: vi.fn<() => void>(),
    suspend: vi.fn<() => void>(),
    resume: vi.fn<() => void>(),
  };
  vi.mocked(initializeRuntime).mockReturnValue(
    Effect.succeed({
      promise: {},
      tenant: () => ({ promise: scope }),
    } as unknown as Runtime),
  );
}

function policy(overrides: Partial<RolePolicy> = {}): RolePolicy {
  const mutate = vi.fn<() => Promise<RoleReceipt>>(async () => confirmed);
  return {
    read: vi.fn<RolePolicy["read"]>(async () => current),
    set: mutate,
    create: mutate,
    update: mutate,
    retire: mutate,
    assign: mutate,
    unassign: mutate,
    initialize: mutate,
    migrate: mutate,
    recover: mutate,
    preview: vi.fn<RolePolicy["preview"]>(),
    ...overrides,
  };
}

function runRole<A, E>(
  body: (roles: EffectRolePolicy, memberships: EffectMemberships) => Effect.Effect<A, E>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const client = yield* makeHeimdall("config", "manifest", options);
      const tenant = yield* client.tenant("north");
      return yield* body(tenant.rolePolicy!, tenant.memberships!);
    }),
  );
}

it("exposes lazy typed role operations and optional membership assignment aliases", async () => {
  const set = vi.fn<RolePolicy["set"]>(async () => confirmed);
  const assign = vi.fn<RolePolicy["assign"]>(async () => confirmed);
  const unassign = vi.fn<RolePolicy["unassign"]>(async () => confirmed);
  const upstream = policy({ set, assign, unassign });
  mockTenant(upstream);
  const program = runRole((roles, memberships) =>
    Effect.gen(function* () {
      const read = roles.read(actor);
      const edit = roles.set(actor, setInput);
      const grant = memberships.assignWorkspaceRole!(actor, assignmentInput);
      const revoke = memberships.unassignWorkspaceRole!(actor, assignmentInput);
      expectTypeOf(edit).toEqualTypeOf<Effect.Effect<RoleReceipt, HeimdallError>>();
      expectTypeOf(grant).toEqualTypeOf<Effect.Effect<RoleReceipt, HeimdallError>>();
      expectTypeOf(roles.assign).toEqualTypeOf<
        NonNullable<EffectMemberships["assignWorkspaceRole"]>
      >();
      expect(upstream.read).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
      expect(unassign).not.toHaveBeenCalled();
      expect(yield* read).toEqual(current);
      expect(yield* edit).toEqual(confirmed);
      expect(yield* grant).toEqual(confirmed);
      expect(yield* revoke).toEqual(confirmed);
    }),
  );
  expect(set).not.toHaveBeenCalled();
  await Effect.runPromise(program);
  expect(set).toHaveBeenCalledExactlyOnceWith(actor, setInput, { signal: expect.any(AbortSignal) });
  expect(assign).toHaveBeenCalledExactlyOnceWith(actor, assignmentInput, {
    signal: expect.any(AbortSignal),
  });
  expect(unassign).toHaveBeenCalledExactlyOnceWith(actor, assignmentInput, {
    signal: expect.any(AbortSignal),
  });
});

it("omits role policy and assignment aliases on legacy configurations", async () => {
  mockTenant();
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeHeimdall("config", "manifest", options);
        return yield* client.tenant("north");
      }),
    ),
  );
  expect(result).not.toHaveProperty("rolePolicy");
  expect(result.memberships).not.toHaveProperty("assignWorkspaceRole");
  expect(result.memberships).not.toHaveProperty("unassignWorkspaceRole");
});

it.each(["before_dispatch", "role_policy", "membership_alias"] as const)(
  "joins cancellation finalization for %s and preserves a dispatched recovery reference",
  async (stage) => {
    const started = Promise.withResolvers<AbortSignal>();
    const aborted = Promise.withResolvers<void>();
    const finalize = Promise.withResolvers<void>();
    const operationId = "role-op-unknown";
    const perform: RolePolicy["set"] = async (_actor, _input, { signal }) => {
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      started.resolve(signal);
      await aborted.promise;
      await finalize.promise;
      if (stage === "before_dispatch") throw new HeimdallError("cancelled");
      throw new HeimdallError("outcome_unknown", operationId);
    };
    mockTenant(
      policy({
        set: perform,
        assign: (principal, _input, call) => perform(principal, setInput, call),
      }),
    );
    const work = Effect.runFork(
      runRole((roles, memberships) =>
        stage === "membership_alias"
          ? memberships.assignWorkspaceRole!(actor, assignmentInput)
          : roles.set(actor, setInput),
      ),
    );
    const signal = await started.promise;
    const interrupted = Effect.runPromise(Fiber.interrupt(work));
    await aborted.promise;
    const beforeFinalization = work.pollUnsafe();
    finalize.resolve();
    await interrupted;
    expect(signal.aborted).toBe(true);
    expect(beforeFinalization).toBeUndefined();
    const exit = work.pollUnsafe()!;
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    const error = Exit.isFailure(exit)
      ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
      : undefined;
    expect(error?.toJSON()).toEqual(
      stage === "before_dispatch" ? undefined : { code: "outcome_unknown", operationId },
    );
  },
);

it("keeps role domain failures typed and leaves programming defects visible", async () => {
  const defect = new TypeError("unexpected operation");
  mockTenant(
    policy({
      read: async () => {
        throw defect;
      },
      set: async () => {
        throw new HeimdallError("conflict");
      },
      recover: async () => {
        throw new HeimdallError("outcome_unknown", "role-op-unknown");
      },
    }),
  );
  const result = await Effect.runPromise(
    runRole((roles) => Effect.flip(roles.set(actor, setInput))),
  );
  expect(result).toMatchObject({ code: "conflict" });
  const unknown = await Effect.runPromise(
    runRole((roles) =>
      Effect.flip(
        roles.recover(actor, {
          operationId: "role-op-unknown",
          proof: "writers-drained",
        }),
      ),
    ),
  );
  expect(unknown).toMatchObject({ code: "outcome_unknown", operationId: "role-op-unknown" });
  const exit = await Effect.runPromiseExit(runRole((roles) => roles.read(actor)));
  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
});
