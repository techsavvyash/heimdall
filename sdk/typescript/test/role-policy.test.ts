import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { parseDeployment, validateManifestShape } from "../src/internal/configuration.js";
import { HeimdallError } from "../src/internal/errors.js";
import {
  tenantRolePolicy,
  type RolePolicy,
  type WorkspaceRolePolicyOptions,
} from "../src/internal/role-policy.js";
import type { Principal } from "../src/runtime.js";
import { capturePreviousRolePolicyModels } from "../src/internal/role-policy-models.js";
import { createRolePolicyRuntime } from "../src/internal/role-policy-runtime.js";
import { postgresRolePolicyStore } from "../src/internal/rolepolicy/postgres.js";
import { createRolePolicy } from "../src/internal/rolepolicy/service.js";
import { membershipTuple, sameBinding } from "../src/internal/rolepolicy/tuples.js";
import type {
  Audit,
  Binding,
  JournalEntry,
  Ports,
  Receipt,
  Scope,
  Snapshot,
  Tuple,
} from "../src/internal/rolepolicy/types.js";
import { compileTenantModel } from "../src/internal/tenant-model.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/workspace-role-policy.json", import.meta.url),
    "utf8",
  ),
) as {
  scope: Scope;
  actor: string;
  target: string;
  defaultManifest: Parameters<typeof compileTenantModel>[0];
  profiles: {
    name: string;
    edit: boolean;
    custom: boolean;
    modelHash: string;
    mayAdjust: boolean;
    mayCreate: boolean;
  }[];
  generationTuples: { generation: number; object: string }[];
};
const { scope, actor, target } = fixture;
const south = { ...scope, workspaceId: "south" };
const signal = new AbortController().signal;

function definition(edit: boolean, custom: boolean) {
  const manifest = structuredClone(fixture.defaultManifest);
  manifest.workspaceRoleControls = {
    editPredefined: edit,
    protectedPermissions: ["members.manage"],
    customRoles: custom
      ? {
          enabled: true,
          allowedPermissions: ["document.read", "document.publish"],
          assignmentRoles: ["owner"],
        }
      : { enabled: false },
  };
  validateManifestShape(manifest);
  const model = compileTenantModel(manifest, {
    productId: scope.productId,
    clientKey: "web",
    manifestVersion: 1,
  });
  return {
    model,
    manifest,
    definition: {
      binding: {
        storeId: "store",
        modelId: "pinned",
        modelHash: model.modelHash,
        manifestVersion: 1,
      },
      mapping: model.rolePolicy!,
    },
  };
}

function runtime(ports?: Partial<Ports>) {
  const snapshots = new Map<string, Snapshot>();
  const journal = new Map<string, JournalEntry>();
  const tuples = new Set<string>();
  const audits: Audit[] = [];
  let lost = false;
  let quiescent = false;
  let allow = true;
  let failAudit = false;
  let currentGeneration = 1;
  let suspended = false;
  let grant = true;
  const roleMemberships = new Set(["owner"]);
  const key = (s: Scope, id: string) => s.workspaceId + ":" + id;
  const snapshot = (s: Scope): Snapshot =>
    snapshots.get(s.workspaceId) ?? {
      workspaceRevision: "1",
      blocked: false,
      state: null,
      binding: null,
    };
  const tupleKey = ({ user, relation, object }: Tuple) => [user, relation, object].join("|");
  const adapter: Ports = {
    store: {
      async load(s) {
        if (suspended) throw new HeimdallError("unavailable");
        return structuredClone(snapshot(s));
      },
      loadMaintenance: async (s) => structuredClone(snapshot(s)),
      ready: async (s, pin) => {
        const { blocked, binding } = snapshot(s);
        if (suspended || blocked || !sameBinding(binding, pin))
          throw new HeimdallError("unavailable");
      },
      find: async (s, id) => journal.get(key(s, id)) ?? null,
      begin: async (s, revision, operation) => {
        const current = snapshot(s);
        if (
          current.blocked ||
          (suspended && operation.action !== "initialize" && operation.action !== "migrate") ||
          current.workspaceRevision !== revision ||
          journal.has(key(s, operation.id))
        )
          throw new HeimdallError("conflict");
        snapshots.set(s.workspaceId, {
          ...current,
          blocked: true,
          workspaceRevision: String(Number(revision) + 1),
        });
        journal.set(key(s, operation.id), { operation, receipt: null });
      },
      finish: async (s, operation, status) => {
        const current = snapshot(s);
        const saved = journal.get(key(s, operation.id))!;
        if (saved.receipt) return saved.receipt;
        const receipt: Receipt = {
          operationId: operation.id,
          revision: status === "confirmed" ? operation.next.revision : operation.baseRevision,
          status,
          ...(operation.roleId ? { roleId: operation.roleId } : {}),
        };
        journal.set(key(s, operation.id), { operation, receipt });
        snapshots.set(s.workspaceId, {
          ...current,
          blocked: false,
          workspaceRevision: String(Number(current.workspaceRevision) + 1),
          ...(status === "confirmed" ? { state: operation.next, binding: operation.binding } : {}),
        });
        return receipt;
      },
    },
    authorize: async () => allow,
    generation: async (_s, user) => (user === actor ? 1 : currentGeneration),
    hasRole: async (_s, _user, r) => roleMemberships.has(r),
    canGrant: async () => grant,
    apply: async (_s, _b, changes) => {
      for (const { tuple, present } of changes) {
        if (present) tuples.add(tupleKey(tuple));
        else tuples.delete(tupleKey(tuple));
      }
      if (lost) throw new Error("lost reply");
    },
    matches: async (_s, _b, changes) =>
      changes.every(({ tuple, present }) => tuples.has(tupleKey(tuple)) === present),
    audit: async (_s, event) => {
      if (failAudit && event.phase === "confirmed") throw new Error("durable audit unavailable");
      audits.push(event);
    },
    verifyQuiescence: async () => quiescent,
    ...ports,
  };
  return {
    ports: adapter,
    tuples,
    audits,
    snapshot,
    roleMemberships,
    setters: {
      suspended(value: boolean) {
        suspended = value;
      },
      lost(value: boolean) {
        lost = value;
      },
      quiescent(value: boolean) {
        quiescent = value;
      },
      allow(value: boolean) {
        allow = value;
      },
      failAudit(value: boolean) {
        failAudit = value;
      },
      generation(value: number) {
        currentGeneration = value;
      },
      grant(value: boolean) {
        grant = value;
      },
    },
  };
}

it.each(fixture.profiles)(
  "enforces independent $name controls and pinned graph mapping",
  async (profile) => {
    const compiled = definition(profile.edit, profile.custom);
    expect(compiled.model.modelHash).toBe(profile.modelHash);
    const { ports, tuples, audits } = runtime();
    const api = createRolePolicy(compiled.definition, ports);
    await expect(api.read(scope, actor, signal)).rejects.toThrow("unavailable");
    await api.initialize(scope, actor, { idempotencyKey: "init" }, signal);
    await api.initialize(south, actor, { idempotencyKey: "init" }, signal);
    const set = () =>
      api.set(
        scope,
        actor,
        {
          expectedRevision: 1,
          idempotencyKey: "switch",
          role: "editor",
          permission: "document.publish",
          enabled: true,
        },
        signal,
      );
    const adjustment = await set().catch((error: unknown) => error);
    expect(adjustment).toMatchObject(
      profile.mayAdjust ? { revision: 2, status: "confirmed" } : { code: "invalid_argument" },
    );
    expect(tuples.has("workspace:north#r_0|ap_0|workspace:north")).toBe(profile.mayAdjust);
    expect(tuples.has("workspace:south#r_0|ap_0|workspace:south")).toBe(false);
    const revision = profile.mayAdjust ? 2 : 1;
    const create = () =>
      api.create(
        scope,
        actor,
        {
          expectedRevision: revision,
          idempotencyKey: "role",
          name: "Reviewer",
          permissions: ["document.read"],
        },
        signal,
      );
    const creation = await create().catch((error: unknown) => error);
    expect(creation).toMatchObject(
      profile.mayCreate
        ? { revision: revision + 1, status: "confirmed" }
        : { code: "invalid_argument" },
    );
    expect(audits.filter(({ phase }) => phase === "confirmed")).toHaveLength(
      2 + Number(profile.mayAdjust) + Number(profile.mayCreate),
    );
  },
);

it("binds memberships to the exact workspace, subject and lifetime", () => {
  for (const { generation, object } of fixture.generationTuples) {
    expect(membershipTuple(scope, target, generation)).toEqual({
      user: target,
      relation: "identity",
      object,
    });
    expect(membershipTuple(south, target, generation).object).not.toBe(object);
    expect(membershipTuple(scope, actor, generation).object).not.toBe(object);
  }
  expect(() => membershipTuple(scope, target, 0)).toThrow("invalid_argument");
});

it("preserves independent grants, retries, tenant isolation and role retirement", async () => {
  const compiled = definition(true, true);
  const { model } = compiled.model;
  expect(JSON.stringify(model)).toContain('"relation":"r_2"');
  const { ports, tuples, setters, roleMemberships } = runtime();
  const api = createRolePolicy(compiled.definition, ports);
  await api.initialize(scope, actor, { idempotencyKey: "init" }, signal);
  await api.initialize(south, actor, { idempotencyKey: "init" }, signal);
  const create = {
    expectedRevision: 1,
    idempotencyKey: "reviewer",
    name: "Reviewer",
    permissions: ["document.read"],
  };
  const created = await api.create(scope, actor, create, signal);
  await expect(api.create(scope, actor, create, signal)).resolves.toEqual(created);
  await expect(api.create(scope, actor, { ...create, name: "other" }, signal)).rejects.toThrow(
    "conflict",
  );
  const roleId = created.roleId!;
  await expect(
    api.assign(
      south,
      actor,
      { roleId, target, expectedRevision: 1, idempotencyKey: "cross" },
      signal,
    ),
  ).rejects.toThrow("not_found");
  const assign = { roleId, target, expectedRevision: 2, idempotencyKey: "assign" };
  roleMemberships.clear();
  await expect(api.assign(scope, actor, assign, signal)).rejects.toThrow("forbidden");
  roleMemberships.add("owner");
  await expect(api.assign(scope, actor, { ...assign, target: actor }, signal)).rejects.toThrow(
    "forbidden",
  );
  await api.assign(scope, actor, assign, signal);
  const anchor = membershipTuple(scope, target, 1).object + "#identity";
  expect([...tuples].some((key) => key.startsWith(anchor + "|member|"))).toBe(true);
  setters.generation(0);
  setters.generation(2);
  expect(
    [...tuples].some((key) =>
      key.startsWith(membershipTuple(scope, target, 2).object + "#identity|"),
    ),
  ).toBe(false);
  await expect(
    api.retire(scope, actor, { roleId, expectedRevision: 3, idempotencyKey: "blocked" }, signal),
  ).rejects.toThrow("conflict");
  await api.unassign(
    scope,
    actor,
    { ...assign, expectedRevision: 3, idempotencyKey: "unassign" },
    signal,
  );
  await api.retire(scope, actor, { roleId, expectedRevision: 4, idempotencyKey: "retire" }, signal);
  const recreated = await api.create(
    scope,
    actor,
    { ...create, expectedRevision: 5, idempotencyKey: "new" },
    signal,
  );
  expect(recreated.roleId).not.toBe(roleId);
  expect([...tuples].some((key) => key.startsWith(anchor + "|member|"))).toBe(false);
  await expect(
    api.create(scope, actor, { ...create, expectedRevision: 5, idempotencyKey: "stale" }, signal),
  ).rejects.toThrow("conflict");
});

it("rejects self escalation and an administrator without current grant authority", async () => {
  const compiled = definition(true, true);
  const { ports, roleMemberships, setters } = runtime();
  const api = createRolePolicy(compiled.definition, ports);
  await api.initialize(scope, actor, { idempotencyKey: "init" }, signal);
  const change = {
    role: "editor",
    permission: "document.publish",
    enabled: true,
    expectedRevision: 1,
    idempotencyKey: "change",
  };
  setters.grant(false);
  await expect(api.set(scope, actor, change, signal)).rejects.toThrow("forbidden");
  setters.grant(true);
  roleMemberships.add("editor");
  await expect(api.set(scope, actor, change, signal)).rejects.toThrow("forbidden");
  roleMemberships.delete("editor");
  await expect(api.set(scope, actor, change, signal)).resolves.toMatchObject({ revision: 2 });
  await expect(
    api.set(
      scope,
      actor,
      { ...change, enabled: false, idempotencyKey: "disable", expectedRevision: 2 },
      signal,
    ),
  ).resolves.toMatchObject({ revision: 3 });
  await expect(api.read(scope, actor, signal)).resolves.toMatchObject({
    switches: { editor: { "document.publish": { enabled: false, overridden: true } } },
  });
});

it.each(["lost", "failAudit"] as const)(
  "holds the gate after %s until verified recovery",
  async (failure) => {
    const compiled = definition(true, true);
    const { ports, setters } = runtime();
    const api = createRolePolicy(compiled.definition, ports);
    await api.initialize(scope, actor, { idempotencyKey: "init" }, signal);
    await api.initialize(south, actor, { idempotencyKey: "init" }, signal);
    const change = {
      role: "editor",
      permission: "document.publish",
      enabled: true,
      expectedRevision: 1,
      idempotencyKey: "change",
    };
    setters[failure](true);
    const error = await api
      .set(scope, actor, change, signal)
      .catch((error: unknown) => error as HeimdallError);
    expect(error).toMatchObject({ code: "outcome_unknown" });
    const id = error.operationId!;
    const restarted = createRolePolicy(compiled.definition, ports);
    await expect(restarted.read(scope, actor, signal)).rejects.toThrow("unavailable");
    await expect(restarted.read(south, actor, signal)).resolves.toMatchObject({ revision: 1 });
    await expect(restarted.set(scope, actor, change, signal)).rejects.toMatchObject({
      code: "outcome_unknown",
      operationId: id,
    });
    await expect(restarted.recover(scope, actor, id, "proof", signal)).rejects.toThrow(
      "unavailable",
    );
    setters[failure](false);
    setters.quiescent(true);
    await expect(restarted.recover(scope, actor, id, "proof", signal)).resolves.toMatchObject({
      operationId: id,
      revision: 2,
    });
    await expect(restarted.read(scope, actor, signal)).resolves.toMatchObject({ revision: 2 });
  },
);

it("refuses incompatible activation and previews permissions and assignments", async () => {
  const { ports } = runtime();
  const old = createRolePolicy(definition(true, true).definition, ports);
  await old.initialize(scope, actor, { idempotencyKey: "init" }, signal);
  const created = await old.create(
    scope,
    actor,
    {
      name: "Reviewer",
      permissions: ["document.read"],
      expectedRevision: 1,
      idempotencyKey: "create",
    },
    signal,
  );
  await old.assign(
    scope,
    actor,
    { roleId: created.roleId!, target, expectedRevision: 2, idempotencyKey: "assign" },
    signal,
  );
  const next = createRolePolicy(definition(false, false).definition, ports);
  await expect(next.read(scope, actor, signal)).rejects.toThrow("unavailable");
  await expect(next.initialize(scope, actor, { idempotencyKey: "next" }, signal)).rejects.toThrow(
    "conflict",
  );
  await expect(next.preview(scope, actor, signal)).resolves.toMatchObject({
    revision: 3,
    affectedRoles: [
      { roleId: created.roleId, assignments: 1, removedPermissions: ["document.read"] },
    ],
    removedAdjustments: [{ role: "editor", permission: "document.publish" }],
  });
});

it("requires an initialized policy and a live database gate", async () => {
  let row = {
    ready: true,
    lifecycle: "active",
    revision: "8",
    mutation_blocked: false,
    binding: null as Binding | null,
    body: null as object | null,
  };
  const fake = Object.assign(new EventEmitter(), {
    query: () => ({ rows: [row] }),
    release: () => undefined,
  });
  const db = postgresRolePolicyStore({ connect: async () => fake } as unknown as Pool);
  const { binding } = definition(true, true).definition;
  await expect(db.ready(scope, binding, signal)).rejects.toThrow("unavailable");
  row = {
    ...row,
    binding,
    body: {
      revision: 1,
      switches: {},
      defaults: {},
      mapping: definition(true, true).definition.mapping,
      roles: [],
    },
  };
  await expect(db.ready(scope, binding, signal)).resolves.toBeUndefined();
  row.mutation_blocked = true;
  await expect(db.ready(scope, binding, signal)).rejects.toThrow("unavailable");
});

it("verifies the client actor and requires both product and current permission to grant", async () => {
  const compiled = definition(true, true);
  const actorPrincipal = { actor: true } as unknown as Principal;
  const wrongClient = { actor: false } as unknown as Principal;
  const seen: string[] = [];
  let productCanGrant = false;
  let actorCanGrant = false;
  const options: WorkspaceRolePolicyOptions = {
    authorize: async (_principal, request) => {
      seen.push(request.action);
      return true;
    },
    authorizeMaintenance: async (_principal, request) => {
      seen.push("maintenance-" + request.action);
      return true;
    },
    authorizeGrant: async () => productCanGrant,
    verifyQuiescence: async () => false,
  };
  const { ports } = runtime();
  const facade: RolePolicy = tenantRolePolicy(compiled.definition, scope, {
    ...ports,
    options,
    verifyActor: async (_scope, supplied) => {
      if (supplied !== actorPrincipal) throw new HeimdallError("unauthenticated");
      return actor;
    },
    hasPermission: async () => actorCanGrant,
    audit: async (scope, _principal, event, signal) => ports.audit(scope, event, signal),
  });
  await expect(
    facade.initialize(wrongClient, { idempotencyKey: "init" }, { signal }),
  ).rejects.toThrow("unauthenticated");
  expect(seen).toEqual([]);
  await facade.initialize(actorPrincipal, { idempotencyKey: "init" }, { signal });
  const request = {
    role: "editor",
    permission: "document.publish",
    enabled: true,
    expectedRevision: 1,
    idempotencyKey: "enable",
  };
  await expect(facade.set(actorPrincipal, request, { signal })).rejects.toThrow("forbidden");
  productCanGrant = true;
  await expect(facade.set(actorPrincipal, request, { signal })).rejects.toThrow("forbidden");
  actorCanGrant = true;
  await expect(facade.set(actorPrincipal, request, { signal })).resolves.toMatchObject({
    revision: 2,
  });
  expect(seen).toEqual(["maintenance-initialize", "set", "set", "set"]);
});

it("validates runtime options before storage access and captures the selected callbacks", async () => {
  const compiled = definition(true, true);
  let dbCalls = 0;
  let actorVerified = false;
  const original = async () => true;
  const pool = {
    connect: async () => {
      dbCalls++;
      throw new Error("not reached");
    },
  } as unknown as Pool;
  const options = {
    authorize: original,
    authorizeMaintenance: original,
    authorizeGrant: original,
    verifyQuiescence: original,
  };
  const input = {
    ...scope,
    definition: compiled.definition,
    pool,
    options,
    graph: {
      checkMembership: async () => true,
      checkRole: async () => true,
      hasTuple: async () => false,
      writeTuples: async () => undefined,
    },
    verifyActor: async () => {
      actorVerified = true;
      return actor;
    },
    hasPermission: async () => false,
    audit: async () => undefined,
  };
  expect(() =>
    createRolePolicyRuntime({
      ...input,
      options: { ...options, authorize: undefined as unknown as typeof original },
    }),
  ).toThrow("invalid_argument");
  expect(dbCalls).toBe(0);
  const active = createRolePolicyRuntime(input)!;
  options.authorizeMaintenance = undefined as unknown as typeof original;
  await expect(
    active
      .tenant(scope.workspaceId)
      .initialize({} as Principal, { idempotencyKey: "init" }, { signal }),
  ).rejects.toThrow("unavailable");
  expect(dbCalls).toBe(1);
  expect(actorVerified).toBe(true);
});

it("migrates only after quiescence, preserving overrides and removing retired relation edges", async () => {
  const old = definition(true, true).definition;
  const { ports, setters, tuples } = runtime();
  const prior = createRolePolicy(old, ports);
  await prior.initialize(scope, actor, { idempotencyKey: "init" }, signal);
  await prior.set(
    scope,
    actor,
    {
      expectedRevision: 1,
      idempotencyKey: "set",
      role: "editor",
      permission: "document.publish",
      enabled: true,
    },
    signal,
  );
  const next = structuredClone(old);
  next.binding = { ...next.binding, manifestVersion: 2, modelId: "next" };
  next.mapping.adjustments.editor!["document.publish"] = {
    ...next.mapping.adjustments.editor!["document.publish"]!,
    relation: "ap_1",
  };
  const seen: string[] = [];
  const candidate = createRolePolicy(next, {
    ...ports,
    apply: (scope, binding, changes, signal) => {
      seen.push(binding.modelId);
      return ports.apply(scope, binding, changes, signal);
    },
  });
  const request = { expectedRevision: 2, idempotencyKey: "migrate", proof: "writers-drained" };
  await expect(candidate.migrate(scope, actor, request, signal)).rejects.toThrow("unavailable");
  setters.quiescent(true);
  await expect(candidate.migrate(scope, actor, request, signal)).resolves.toMatchObject({
    revision: 3,
  });
  expect(seen).toEqual(["pinned", "next"]);
  expect(tuples.has("workspace:north#r_0|ap_0|workspace:north")).toBe(false);
  expect(tuples.has("workspace:north#r_0|ap_1|workspace:north")).toBe(true);
  await expect(candidate.read(scope, actor, signal)).resolves.toMatchObject({
    revision: 3,
    switches: { editor: { "document.publish": { enabled: true, overridden: true } } },
  });
  await expect(prior.read(scope, actor, signal)).rejects.toThrow("unavailable");
});

it("captures matching historical pins without I/O and verifies the published model before use", async () => {
  const config = {
    ...scope,
    schemaVersion: 1,
    issuer: "https://issuer.example.com",
    audience: "workspace-api",
    clientId: "web-client",
    zitadelProjectId: "project",
    clientKey: "web",
    manifestVersion: 1,
    openfga: { url: "https://fga.example.com", storeId: "store", modelId: "previous" },
  };
  const { workspaceId: _workspace, ...deployment } = config;
  const oldManifest = definition(true, true).manifest;
  const currentManifest = { ...definition(false, true).manifest, version: 2 };
  const current = parseDeployment(
    JSON.stringify({
      ...deployment,
      manifestVersion: 2,
      openfga: { ...config.openfga, modelId: "candidate" },
    }),
    JSON.stringify(currentManifest),
  );
  const old = { configJSON: JSON.stringify(deployment), manifestJSON: JSON.stringify(oldManifest) };
  const previous = parseDeployment(old.configJSON, old.manifestJSON);
  let credentialLoads = 0;
  const options: WorkspaceRolePolicyOptions = {
    authorize: async () => true,
    authorizeGrant: async () => true,
    authorizeMaintenance: async () => true,
    verifyQuiescence: async () => true,
    previousDeployments: [old],
  };
  const credential = async () => {
    credentialLoads++;
    return "current-key";
  };
  for (const mismatched of [
    { ...deployment, environment: "other" },
    { ...deployment, clientId: "alternate" },
    { ...deployment, openfga: { ...deployment.openfga, url: "https://other.example.com" } },
    { ...deployment, openfga: { ...deployment.openfga, storeId: "other" } },
  ]) {
    const result = () =>
      capturePreviousRolePolicyModels(
        current,
        { ...options, previousDeployments: [{ ...old, configJSON: JSON.stringify(mismatched) }] },
        credential,
      );
    expect(result).toThrow("invalid_argument");
  }
  const resolve = capturePreviousRolePolicyModels(current, options, credential)!;
  old.configJSON = JSON.stringify({
    ...deployment,
    openfga: { ...deployment.openfga, url: "https://other.example.com" },
  });
  expect(credentialLoads).toBe(0);
  const pin = {
    storeId: deployment.openfga.storeId,
    modelId: deployment.openfga.modelId,
    modelHash: previous.artifact.modelHash,
    manifestVersion: deployment.manifestVersion,
  };
  const wrong = { ...pin, modelId: "unknown" };
  await expect(resolve(wrong, signal)).rejects.toThrow("unavailable");
  expect(credentialLoads).toBe(0);
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        authorization_model: { ...(previous.artifact.model as object), id: pin.modelId },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        authorization_model: { ...(current.artifact.model as object), id: pin.modelId },
      }),
    );
  vi.stubGlobal("fetch", request);
  try {
    await expect(resolve(pin, signal)).resolves.toBeDefined();
    await expect(resolve(pin, signal)).rejects.toThrow("unavailable");
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe("https://fga.example.com/stores/store/authorization-models/previous");
    expect(new Headers(init!.headers).get("authorization")).toBe("Bearer current-key");
  } finally {
    vi.unstubAllGlobals();
  }
});

const readinessCases = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/role-policy-readiness.json", import.meta.url),
    "utf8",
  ),
) as {
  name: string;
  lifecycle: string;
  state: string;
  workspaceRevision: string;
  observedRevision: string;
  blocked?: boolean;
  readable?: boolean;
  error?: string;
}[];

it.each(readinessCases)("checks role-policy binding for $name", async (test) => {
  const { binding, mapping } = definition(true, true).definition;
  const storedBinding = test.state === "current" ? binding : { ...binding, modelId: "previous" };
  const fake = Object.assign(new EventEmitter(), {
    query: () => ({
      rows: [
        {
          ready: true,
          lifecycle: test.lifecycle,
          revision: test.workspaceRevision,
          mutation_blocked: test.blocked ?? false,
          binding: test.state === "missing" ? null : storedBinding,
          body:
            test.state === "missing"
              ? null
              : {
                  revision: 1,
                  switches: {},
                  defaults: {},
                  mapping,
                  roles: [],
                },
        },
      ],
    }),
    release: () => undefined,
  });
  const store = postgresRolePolicyStore({ connect: async () => fake } as unknown as Pool);
  const category = (error: unknown) => {
    if (error instanceof HeimdallError) return error.code;
    throw error;
  };
  await expect(
    store.requireBinding(scope, binding, test.observedRevision, signal).catch(category),
  ).resolves.toBe(test.error);
  await expect(store.ready(scope, binding, signal).catch(category)).resolves.toBe(
    test.readable ? undefined : "unavailable",
  );
});

it("initializes and migrates a suspended workspace through explicit role maintenance", async () => {
  const { ports, setters } = runtime();
  setters.suspended(true);
  const original = definition(true, true).definition;
  const old = createRolePolicy(original, ports);
  await expect(
    old.initialize(scope, actor, { idempotencyKey: "maintenance_init" }, signal),
  ).resolves.toMatchObject({ status: "confirmed", revision: 1 });
  await expect(old.read(scope, actor, signal)).rejects.toThrow("unavailable");
  await expect(
    old.set(
      scope,
      actor,
      {
        role: "editor",
        permission: "document.publish",
        enabled: true,
        idempotencyKey: "ordinary",
        expectedRevision: 1,
      },
      signal,
    ),
  ).rejects.toThrow("unavailable");

  const next = createRolePolicy(
    {
      ...original,
      binding: { ...original.binding, modelId: "candidate", manifestVersion: 2 },
    },
    ports,
  );
  await expect(next.preview(scope, actor, signal)).resolves.toMatchObject({
    previous: original.binding,
    revision: 1,
  });
  setters.quiescent(true);
  await expect(
    next.migrate(
      scope,
      actor,
      {
        idempotencyKey: "maintenance_migration",
        expectedRevision: 1,
        proof: "writers_drained",
      },
      signal,
    ),
  ).resolves.toMatchObject({ status: "confirmed", revision: 2 });
  setters.suspended(false);
  await expect(next.read(scope, actor, signal)).resolves.toMatchObject({ revision: 2 });
});

it("reconciles an uncertain role mutation while the workspace is suspended", async () => {
  const { ports, setters } = runtime();
  const api = createRolePolicy(definition(true, true).definition, ports);
  await api.initialize(scope, actor, { idempotencyKey: "start" }, signal);
  setters.lost(true);
  const operation = await api
    .set(
      scope,
      actor,
      {
        role: "editor",
        permission: "document.publish",
        enabled: true,
        idempotencyKey: "lost",
        expectedRevision: 1,
      },
      signal,
    )
    .catch((err: unknown) => {
      if (err instanceof HeimdallError && err.code === "outcome_unknown" && err.operationId)
        return err.operationId;
      throw err;
    });
  expect(typeof operation).toBe("string");
  setters.suspended(true);
  setters.quiescent(true);
  await expect(
    api.recover(scope, actor, operation as string, "writers_drained", signal),
  ).resolves.toMatchObject({ status: "confirmed", revision: 2 });
});
