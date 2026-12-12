import { expect, it, vi } from "vitest";
import type { AuditedAuthentication } from "../src/internal/audited-authentication.js";
import { HeimdallError } from "../src/internal/errors.js";
import { managedMemberships } from "../src/internal/managed-memberships.js";
import type { PinnedModel } from "../src/internal/model-binding.js";
import type { OperationRecords } from "../src/internal/postgres/operations.js";
import type { ManagedWorkspace } from "../src/internal/postgres/workspaces.js";
import type { IdentityGate, Principal } from "../src/runtime.js";

const issuer = "https://identity.example";
const config = {
  productId: "ledger",
  environment: "test",
  issuer,
  manifestVersion: 1,
  openfga: { storeId: "store", modelId: "model" },
};
const actor = { issuer, subject: "owner" } as Principal;
const input = { target: { issuer, subject: "recipient" }, roles: [], idempotencyKey: "invite_1" };
const call = { signal: new AbortController().signal };
type JournalStub = { operationId: string; workspaceId: string; updatedAt: number; state: string };

function setup(
  state: "pending" | "uncertain" | null,
  blocked: boolean,
  options: {
    boundIdentity?: boolean;
    roleBinding?: "ready" | "missing" | "disabled";
    workspaceError?: HeimdallError;
  } = {},
) {
  const workspace: ManagedWorkspace = {
    schemaVersion: 1,
    productId: config.productId,
    environment: config.environment,
    workspaceId: "north",
    name: "North",
    lifecycle: "active",
    mutationBlocked: blocked,
    revision: "28",
    createdAt: 1,
    updatedAt: 1,
  };
  const audit = vi.fn<AuditedAuthentication["checkPermission"]>(async (...args) =>
    args[5](call.signal, "decision"),
  );
  const find = vi.fn<(intent: unknown, key: string) => Promise<JournalStub | null>>(
    async (_intent, key) =>
      state === null || key !== input.idempotencyKey
        ? null
        : { operationId: "prior_1", workspaceId: "north", updatedAt: 1, state },
  );
  const begin = vi.fn<OperationRecords["beginMembership"]>();
  const advance = vi.fn<
    (id: string, actor: unknown, generation: unknown, next: string) => Promise<JournalStub>
  >(async (_id, _actor, _generation, next) => ({
    operationId: "prior_1",
    workspaceId: "north",
    updatedAt: 1,
    state: { dispatch: "dispatching", confirm: "confirmed", complete: "completed" }[next]!,
  }));
  const check = vi.fn<(workspace: string, revision: string, signal: AbortSignal) => Promise<void>>(
    async () => {
      if (options.roleBinding === "missing") throw new HeimdallError("unavailable");
    },
  );
  let direct = new Set<string>();
  const write = vi.fn<PinnedModel["writeDirectMembership"]>(async (_user, _workspace, writes) => {
    direct = new Set(writes);
  });
  const graph = {
    verify: async () => ({ roles: { owner: { assignment: "owner_role" } } }),
    checkRole: async () => true,
    directMembership: async () => direct,
    writeDirectMembership: write,
  };
  const { memberships } = managedMemberships(
    "north",
    config,
    "owner",
    "policy_1",
    { findIntent: find, beginMembership: begin, advance } as unknown as OperationRecords,
    {
      get: async () => {
        if (options.workspaceError) throw options.workspaceError;
        return workspace;
      },
    },
    { owns: () => true, checkPermission: audit } as unknown as AuditedAuthentication,
    graph as unknown as PinnedModel,
    {} as IdentityGate,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      boundIdentity: options.boundIdentity ?? true,
      ...(options.roleBinding === "disabled" ? {} : { requireRoleBinding: check }),
    },
  );
  return { memberships, audit, check, begin, advance, write };
}

it("blocks normal membership authorization and reservation on missing role policy", async () => {
  const { memberships, audit, check, begin, advance, write } = setup(null, false, {
    roleBinding: "missing",
  });
  await expect(memberships.authorizeInvitation(actor, input, call)).rejects.toMatchObject({
    code: "unavailable",
  });
  await expect(memberships.add(actor, input, call)).rejects.toMatchObject({ code: "unavailable" });
  expect(audit.mock.calls.map((args) => args[2])).toEqual([
    "invitation.issue",
    "membership.add_member",
  ]);
  expect(check).toHaveBeenCalledTimes(2);
  expect(check).toHaveBeenCalledWith("north", "28", call.signal);
  expect(begin).not.toHaveBeenCalled();
  expect(advance).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it("keeps the managed reservation gate while rechecking a pending operation's role binding", async () => {
  const ready = setup("pending", true);
  await expect(ready.memberships.add(actor, input, call)).resolves.toMatchObject({
    operationId: "prior_1",
    status: "confirmed",
  });
  expect(ready.check).toHaveBeenCalledWith("north", "28", call.signal);
  expect(ready.begin).not.toHaveBeenCalled();
  expect(ready.advance).toHaveBeenCalledTimes(3);
  expect(ready.write).toHaveBeenCalledTimes(1);

  const stale = setup("pending", true, { roleBinding: "missing" });
  await expect(stale.memberships.add(actor, input, call)).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(stale.advance).not.toHaveBeenCalled();
  expect(stale.write).not.toHaveBeenCalled();

  const blocked = setup(null, true);
  await expect(blocked.memberships.add(actor, input, call)).rejects.toMatchObject({
    code: "unavailable",
  });
  await expect(blocked.memberships.authorizeInvitation(actor, input, call)).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(blocked.check).not.toHaveBeenCalled();
  expect(blocked.begin).not.toHaveBeenCalled();
});

it("returns the pre-existing uncertain receipt while normal role readiness is unavailable", async () => {
  const { memberships, check, advance, write } = setup("uncertain", true, {
    roleBinding: "missing",
  });
  await expect(memberships.add(actor, input, call)).resolves.toMatchObject({
    operationId: "prior_1",
    status: "pending",
    reason: "recovery_required",
  });
  expect(check).not.toHaveBeenCalled();
  expect(advance).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it.each([
  { profile: "legacy", boundIdentity: false, code: "forbidden" },
  { profile: "bound", boundIdentity: true, code: "unavailable" },
] as const)(
  "keeps the $profile competing return while replaying the original operation on a paused workspace",
  async ({ boundIdentity, code }) => {
    const { memberships, begin, advance, write } = setup("uncertain", true, {
      boundIdentity,
      roleBinding: "disabled",
    });
    await expect(memberships.add(actor, input, call)).resolves.toEqual({
      operationId: "prior_1",
      workspaceId: "north",
      status: "pending",
      reason: "recovery_required",
    });
    await expect(
      memberships.remove(actor, { target: input.target, idempotencyKey: "competing_remove" }, call),
    ).rejects.toMatchObject({ code });
    await expect(memberships.authorizeInvitation(actor, input, call)).rejects.toMatchObject({
      code,
    });
    expect(begin).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  },
);

it("propagates failed workspace reads in a legacy deployment", async () => {
  const { memberships, begin } = setup(null, false, {
    boundIdentity: false,
    roleBinding: "disabled",
    workspaceError: new HeimdallError("unavailable"),
  });
  await expect(
    memberships.remove(actor, { target: input.target, idempotencyKey: "remove" }, call),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(begin).not.toHaveBeenCalled();
});
