import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { expect, test, vi } from "vitest";
import type { AuditedAuthentication } from "../src/internal/audited-authentication.js";
import {
  createResourceAccess,
  captureResourceAccess,
} from "../src/internal/managed-resource-access.js";
import type { PinnedModel } from "../src/internal/model-binding.js";
import { createManagedResources } from "../src/internal/resource-runtime.js";
import type * as ResourceRuntime from "../src/internal/resource-runtime.js";
import { compileTenantModel } from "../src/internal/tenant-model.js";
import { parsePolicyJSON, type PolicySubject } from "../src/policy.js";
import type { Principal, ResourceRef } from "../src/runtime.js";

vi.mock("../src/internal/resource-runtime.js", async (load) => ({
  ...(await load<typeof ResourceRuntime>()),
  createManagedResources: vi.fn<typeof createManagedResources>(),
}));

const fixture = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/managed-policy.json", import.meta.url), "utf8"),
) as {
  manifest: Parameters<typeof compileTenantModel>[0];
  overrideSource: string;
  scope: { productId: string; environment: string; issuer: string };
  workspaceId: string;
  kind: string;
  id: string;
  incarnation: string;
  subjects: Record<"actor" | "authority", PolicySubject>;
  nowMillis: number;
};
const vectors = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/resource-discovery-conditions.json", import.meta.url),
    "utf8",
  ),
) as {
  checks: Array<{
    name: string;
    amount?: number;
    allowed?: boolean;
    assertion?: string;
    replace?: boolean;
    failure?: boolean;
    ceiling?: boolean;
    cancel?: boolean;
    error?: string;
    lookup: number;
    load: number;
    evaluate: number;
  }>;
};
const manifest = fixture.manifest;
const artifact = compileTenantModel(manifest, {
  productId: manifest.productId,
  manifestVersion: manifest.version,
  clientKey: "web",
});
const policy = parsePolicyJSON(fixture.overrideSource, {
  actions: ["read", "edit", "review"],
  workspacePermissions: manifest.permissions,
  roles: Object.keys(manifest.roles),
  relations: ["creator", "editor"],
});
const ref = { workspaceId: fixture.workspaceId, type: fixture.kind, id: fixture.id };
const actor = Object.freeze({
  issuer: fixture.scope.issuer,
  subject: "reviewer",
  kind: "human",
}) as Principal;
const parent = "discovery-parent";
type ManagedResources = Awaited<ReturnType<typeof createManagedResources>>;

test.each(vectors.checks)("$name", async (vector) => {
  const controller = new AbortController();
  const signal = controller.signal;
  let current = fixture.incarnation;
  let evaluations = 0;
  const reads: ResourceRef[] = [];
  const loads: unknown[] = [];
  const audits: unknown[] = [];
  const admissions: unknown[] = [];
  const approved = async () => true;
  const model = {
    check: approved,
    checkRole: approved,
    checkMembership: approved,
  } as unknown as PinnedModel;
  const auth = {
    async checkPermission(...args: Parameters<AuditedAuthentication["checkPermission"]>) {
      const [principal, workspace, action, , , evaluate, operation, linked, target] = args;
      audits.push({ principal, workspace, action, linked, target });
      return evaluate(operation, "item-decision");
    },
    verifiedActors() {
      const subject = { kind: "human", issuer: actor.issuer, subject: actor.subject } as const;
      return { identity: { actor: subject, authority: subject, mode: "independent" } };
    },
    allowsTarget(p: Principal, decision: unknown) {
      admissions.push({ p, decision });
      return !vector.ceiling;
    },
    admitTarget: async (p: Principal, decision: unknown) => {
      admissions.push({ p, decision });
      return true;
    },
  } as unknown as AuditedAuthentication;
  const activation = captureResourceAccess(
    manifest,
    artifact,
    {
      async lookup(scoped) {
        reads.push(scoped);
        return current;
      },
      creatorRelations: { document: "creator" },
    },
    {
      document: { policy, resolvers: { "actor.limit": () => ({ value: 10000 }) } },
    },
  )!;
  const pool = {
    async connect() {
      return {
        on() {},
        removeListener() {},
        release() {},
        async query() {
          return {
            rows: [
              {
                ready: true,
                lifecycle: "active",
                mutation_blocked: false,
                denied: false,
                generation: "1",
                active: true,
              },
            ],
          };
        },
      };
    },
  } as unknown as Pool;
  vi.mocked(createManagedResources).mockResolvedValue({
    administration: {
      forResource: vi.fn<ManagedResources["administration"]["forResource"]>(),
      recover: vi.fn<NonNullable<ManagedResources["administration"]["recover"]>>(),
    },
    resolve: async () => null,
    async evaluate(resource, consult) {
      evaluations++;
      return consult({
        resource: { ...resource, incarnation: current },
        nowMillis: fixture.nowMillis,
        creatorRelation: "creator",
        relation: async () => false,
      });
    },
  });
  const access = await createResourceAccess(
    activation,
    {
      pool,
      auth,
      issuer: fixture.scope.issuer,
      model,
      version: "v1",
      allows: approved,
      controls: {} as Parameters<typeof createResourceAccess>[1]["controls"],
      scope: {
        ...fixture.scope,
        storeId: "store",
        modelId: "model",
        modelHash: artifact.modelHash,
        manifestVersion: manifest.version,
      },
    },
    signal,
  );
  const outcome = await access
    .check(actor, ref, "review", {}, signal, parent, false, async (record, operation) => {
      loads.push({ record, operation });
      if (vector.cancel) controller.abort();
      if (vector.failure) throw new Error("private attribute source response");
      if (vector.replace) current = "inc_3";
      return {
        ...(vector.assertion ? { incarnation: vector.assertion } : {}),
        attributes: { "resource.amount": vector.amount ?? 5000, "resource.labels": ["ready"] },
      };
    })
    .catch((error: unknown) => error);
  expect(outcome).toMatchObject(
    vector.error ? { code: vector.error, message: vector.error } : { allowed: vector.allowed },
  );
  expect(reads).toEqual(Array.from({ length: vector.lookup }, () => ref));
  expect(loads).toEqual(
    Array.from({ length: vector.load }, () => ({
      record: { ...ref, incarnation: fixture.incarnation },
      operation: signal,
    })),
  );
  expect(evaluations).toBe(vector.evaluate);
  expect(audits).toEqual([
    {
      principal: actor,
      workspace: fixture.workspaceId,
      action: "document.review",
      linked: parent,
      target: { type: "resource_document", id: expect.stringMatching(/^doc_1\.[.a-f0-9]+$/) },
    },
  ]);
  expect(admissions).toEqual([
    { p: actor, decision: { permission: "review", resourceType: "document" } },
    ...Array.from({ length: vector.lookup }, () => ({
      p: actor,
      decision: { permission: "review", resourceType: "document", resourceId: fixture.incarnation },
    })),
  ]);
});
