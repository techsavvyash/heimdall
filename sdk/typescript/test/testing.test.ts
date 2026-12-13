import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as production from "../src/index.js";
import { HeimdallError } from "../src/index.js";
import type { Principal, Tenant } from "../src/index.js";
import {
  createTestHeimdall,
  UnsupportedTestFeatureError,
  type TestHeimdallOptions,
} from "../src/testing.js";

type Fixtures = Omit<TestHeimdallOptions, "clock"> & {
  manifest: Record<string, unknown>;
  startAt: number;
  requested: readonly string[];
  decisions: {
    name: string;
    label: string;
    workspaceId: string;
    roles: string[];
    allowed: string[];
  }[];
  boundaries: { name: string; label: string; offsetMs: number; outcome: string }[];
  failures: {
    dependency: Parameters<ReturnType<typeof createTestHeimdall>["setFailure"]>[0];
    code: string;
    authenticationAffected: boolean;
  }[];
};
const fixture = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/testing-sdk-v1.json", import.meta.url), "utf8"),
) as Fixtures;
const { manifest, startAt, requested, decisions, boundaries, failures, ...inputs } = fixture;
const manifestJSON = JSON.stringify(manifest);
const call = { signal: new AbortController().signal };
const network = vi.fn<typeof fetch>(() => Promise.reject(new Error("Unexpected network request")));
beforeEach(() => {
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  assert.equal(network.mock.calls.length, 0, "unexpected network access");
  vi.unstubAllGlobals();
});

function setup(options?: Partial<TestHeimdallOptions>) {
  let now = startAt;
  return {
    fake: createTestHeimdall(manifestJSON, { ...inputs, clock: () => now, ...options }),
    at(offsetMs: number) {
      now = startAt + offsetMs;
    },
  };
}

async function outcome<T>(operation: Promise<T>): Promise<T | string> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof HeimdallError) return error.code;
    throw error;
  }
}

test.each(decisions)("$name has the declared roles and decisions", async (scenario) => {
  const { fake } = setup();
  const actor = await fake.authenticate(scenario.label, call);
  expect(actor).toMatchObject({
    issuer: inputs.issuer,
    productId: manifest.productId,
    environment: inputs.environment,
    policyVersion: inputs.policyVersion,
    kind: "human",
    identityValidatedAt: startAt,
  });
  const workspace = fake.tenant(scenario.workspaceId);
  expect(await workspace.roles(actor, call)).toEqual(scenario.roles);
  expect(await workspace.permissions(actor, call)).toEqual(scenario.allowed);
  expect(await workspace.checkPermissions(actor, [], call)).toEqual([]);
  expect(await workspace.checkPermissions(actor, requested, call)).toEqual(
    requested.map((permission) => ({ permission, allowed: scenario.allowed.includes(permission) })),
  );
  for (const permission of requested) {
    const allowed = scenario.allowed.includes(permission);
    expect(await workspace.can(actor, permission, call)).toBe(allowed);
    expect(await outcome(workspace.require(actor, permission, call))).toBe(
      allowed ? undefined : "forbidden",
    );
  }
});

test.each(boundaries)("$name applies the exact clock boundary", async (boundary) => {
  const { fake, at } = setup();
  const actor = await fake.authenticate(boundary.label, call);
  at(boundary.offsetMs);
  const workspace = fake.tenant("north");
  expect(await outcome(workspace.can(actor, "document.read", call))).toBe(
    boundary.outcome === "allowed" ? true : boundary.outcome,
  );
  const fresh = await outcome(fake.authenticate(boundary.label, call));
  const refreshed =
    typeof fresh === "string" ? fresh : await outcome(workspace.can(fresh, "document.read", call));
  expect(refreshed).toBe(boundary.outcome === "unauthenticated" ? "unauthenticated" : true);
});

test.each(failures)("$dependency outage withholds affected results", async (failure) => {
  const { fake } = setup();
  const actor = await fake.authenticate("reader", call);
  const workspace = fake.tenant("north");
  fake.setFailure(failure.dependency, true);
  const auth = await outcome(fake.authenticate("reader", call));
  expect(typeof auth === "string" ? auth : auth.kind).toBe(
    failure.authenticationAffected ? failure.code : "human",
  );
  await expect(workspace.can(actor, "document.read", call)).rejects.toMatchObject({
    code: failure.code,
  });
  await expect(workspace.require(actor, "document.read", call)).rejects.toMatchObject({
    code: failure.code,
  });
  await expect(workspace.roles(actor, call)).rejects.toMatchObject({ code: failure.code });
  await expect(workspace.permissions(actor, call)).rejects.toMatchObject({ code: failure.code });
  await expect(workspace.checkPermissions(actor, requested, call)).rejects.toMatchObject({
    code: failure.code,
  });
  fake.setFailure(failure.dependency, false);
  await expect(workspace.can(actor, "document.read", call)).resolves.toBe(true);
});

test("isolates fixture authority, copies seed data and rejects invalid calls", async () => {
  const member = { ...inputs.members[0]! };
  const identity = { ...inputs.identities[0]! };
  const options = {
    ...inputs,
    members: [member, ...inputs.members.slice(1)],
    identities: [identity, ...inputs.identities.slice(1)],
  };
  const { fake } = setup(options);
  const { fake: sibling } = setup();
  const workspace = fake.tenant("north");
  const actor = await fake.authenticate("reader", call);
  const siblingActor = await sibling.authenticate("reader", call);
  member.roles = ["owner"];
  identity.expiresAt = startAt;
  expect(await fake.authenticate("reader", call)).toMatchObject({ kind: "human" });
  expect(await workspace.roles(actor, call)).toEqual(["reader"]);
  await expect(workspace.can(siblingActor, "document.read", call)).rejects.toMatchObject({
    code: "unauthenticated",
  });
  await expect(workspace.can({ ...actor }, "document.read", call)).rejects.toMatchObject({
    code: "unauthenticated",
  });
  await expect(fake.authenticate("unknown", call)).rejects.toMatchObject({
    code: "unauthenticated",
  });
  await expect(workspace.can(actor, "document.unknown", call)).rejects.toMatchObject({
    code: "invalid_argument",
  });
  await expect(
    workspace.checkPermissions(actor, [requested[0]!, requested[0]!], call),
  ).rejects.toMatchObject({ code: "invalid_argument" });
  for (const [reason, code] of [
    [undefined, "cancelled"],
    [new DOMException("expired", "TimeoutError"), "deadline_exceeded"],
  ] as const) {
    const stopped = { signal: AbortSignal.abort(reason) };
    await expect(fake.authenticate("reader", stopped)).rejects.toMatchObject({ code });
    await expect(workspace.require(actor, "document.read", stopped)).rejects.toMatchObject({
      code,
    });
  }
  fake.setFailure("authorization", true);
  expect(await sibling.tenant("north").can(siblingActor, "document.read", call)).toBe(true);
});

test("keeps unsupported paths explicit and production exports isolated", () => {
  const { fake } = setup();
  expect(() => fake.tenant("north").resource("document", "doc-1")).toThrow(
    UnsupportedTestFeatureError,
  );
  expect(() =>
    createTestHeimdall(
      JSON.stringify({
        ...manifest,
        resources: {
          document: { relations: {}, permissions: { read: [["workspace:document.read"]] } },
        },
      }),
      { ...inputs, clock: () => startAt },
    ),
  ).toThrow(UnsupportedTestFeatureError);
  expect(() =>
    createTestHeimdall(
      JSON.stringify({ ...manifest, workspaceRoleControls: { editPredefined: true } }),
      { ...inputs, clock: () => startAt },
    ),
  ).toThrow(UnsupportedTestFeatureError);
  expect(() =>
    setup({
      clientPolicies: [{ ...inputs.clientPolicies[0]!, modes: ["independent", "delegated"] }],
    }),
  ).toThrow(UnsupportedTestFeatureError);
  expect(production).not.toHaveProperty("createTestHeimdall");
});

test("injects the real service's authorization interface", async () => {
  const { fake } = setup();
  const save = vi.fn<(workspaceId: string, documentId: string) => Promise<void>>();
  const publish = (access: Pick<Tenant, "require">) => async (actor: Principal) => {
    await access.require(actor, "document.publish", call);
    await save("north", "doc-1");
  };
  const run = publish(fake.tenant("north"));
  await expect(run(await fake.authenticate("reader", call))).rejects.toMatchObject({
    code: "forbidden",
  });
  expect(save).not.toHaveBeenCalled();
  const publisher = await fake.authenticate("publisher", call);
  await run(publisher);
  expect(save).toHaveBeenCalledExactlyOnceWith("north", "doc-1");
  fake.setFailure("audit", true);
  await expect(run(publisher)).rejects.toMatchObject({ code: "audit_unavailable" });
  expect(save).toHaveBeenCalledTimes(1);
});
