import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { createResourceStore } from "../src/internal/resources/postgres.js";
import { createResourceRuntime } from "../src/internal/resources/runtime.js";
import {
  author,
  edge,
  generationSubject,
  object,
  layoutPin,
  operationKey,
  operationPin,
  parent,
  requestDigest,
  workspaceMembers,
} from "../src/internal/resources/state.js";
import type {
  Definition,
  Graph,
  Incarnation,
  Mutation,
  MutationAudit,
  Options,
  RecoveryContext,
  ResourceScope,
  Store,
  Tuple,
} from "../src/internal/resources/types.js";

const f = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/resource-runtime.json", import.meta.url),
    "utf8",
  ),
) as {
  scope: ResourceScope;
  resource: Incarnation;
  definition: Definition;
  creator: string;
  assignee: string;
  expiresAt: number;
  checks: {
    name: string;
    now: number;
    relation: string;
    historical: boolean;
    actor: "creator" | "assignee";
    generation: number;
    allowed: boolean;
  }[];
  encodings: {
    operationKey: string;
    operationId: string;
    requestDigest: string;
    layoutPin: string;
    operationPin: string;
    object: string;
    historyObject: string;
    assigneeGeneration: string;
  };
};
const signal = new AbortController().signal;
const grant: Mutation = {
  actor: f.creator,
  kind: "grant",
  incarnation: f.resource.incarnation,
  relation: "editor",
  target: f.assignee,
  idempotencyKey: f.encodings.operationKey,
  expiresAt: f.expiresAt,
};

it("uses shared resource, author, assignee and operation encodings", () => {
  const { scope, resource, definition, encodings } = f;
  const operation = operationKey(scope, grant);
  const layout = layoutPin(scope, resource.workspaceId, definition);
  const binding = operationPin(scope, layout);
  expect(operation).toBe(encodings.operationId);
  expect(layout).toBe(encodings.layoutPin);
  expect(binding).toBe(encodings.operationPin);
  expect(requestDigest(operation, resource, grant, binding)).toBe(encodings.requestDigest);
  expect(object(scope, resource, definition.graphType)).toBe(encodings.object);
  expect(object(scope, resource, definition.graphType, true)).toBe(encodings.historyObject);
  expect(generationSubject(scope, resource.workspaceId, f.assignee, 1)).toBe(
    encodings.assigneeGeneration,
  );
});

function harness(scope: ResourceScope = f.scope) {
  const key = ({ user, relation, object }: Tuple) => JSON.stringify([user, relation, object]);
  const tuples = new Set<string>();
  let loseReply = false;
  let failRead = false;
  let proofAllowed = false;
  let failAudit = false;
  let incarnation: string | null = f.resource.incarnation;
  let instant = 50;
  const graph: Graph = {
    async has(tuple) {
      if (failRead) throw new Error("test graph read failed");
      return tuples.has(key(tuple));
    },
    check: async (tuple) => tuple.user === f.creator || tuple.user === f.assignee,
    async write(writes, deletes) {
      for (const tuple of writes) tuples.add(key(tuple));
      for (const tuple of deletes) tuples.delete(key(tuple));
      if (loseReply) throw new Error("test graph write lost its reply");
    },
  };
  const audits: MutationAudit[] = [];
  const proofs: RecoveryContext[] = [];
  const options = (store: Store): Options => ({
    scope,
    store,
    graph,
    lookup: async () => incarnation,
    definition: () => f.definition,
    generation: async () => 1,
    member: async () => true,
    authorize: async () => true,
    async audit(event) {
      if (event.stage !== "intent" && failAudit) throw new Error("test audit store unavailable");
      audits.push(event);
    },
    async verifyQuiescence(context) {
      proofs.push(context);
      return proofAllowed;
    },
    now: () => instant,
  });
  return {
    graph,
    options,
    audits,
    proofs,
    setInstant(value: number) {
      instant = value;
    },
    setIncarnation(value: string | null) {
      incarnation = value;
    },
    loseReply(value: boolean) {
      loseReply = value;
    },
    failRead(value: boolean) {
      failRead = value;
    },
    verifyProof(value: boolean) {
      proofAllowed = value;
    },
    failAudit(value: boolean) {
      failAudit = value;
    },
  };
}

async function seeded() {
  const h = harness();
  const { scope, resource, definition, creator, assignee, expiresAt } = f;
  const assignments = [
    edge(
      scope,
      resource,
      definition,
      "creator",
      generationSubject(scope, resource.workspaceId, creator, 1),
    ),
    edge(
      scope,
      resource,
      definition,
      "editor",
      generationSubject(scope, resource.workspaceId, assignee, 1),
    ),
    edge(scope, resource, definition, "reviewer", workspaceMembers(resource.workspaceId)),
  ];
  const history = author(scope, resource, definition, creator);
  await h.graph.write([parent(scope, resource, definition), history, ...assignments], [], signal);
  const store: Store = {
    ready: async () => {},
    gate: async () => ({ lifecycle: "active", blocked: false, revision: "1" }),
    incarnation: async () => ({
      pin: layoutPin(scope, resource.workspaceId, definition),
      retired: false,
      creator,
    }),
    businessId: async () => f.resource.id,
    async assignment(_scope, _ref, relation, subject) {
      return assignments.some((assignment) => {
        const tuple = edge(scope, resource, definition, relation, subject);
        return assignment.relation === tuple.relation && assignment.user === tuple.user;
      })
        ? { expiresAt }
        : null;
    },
    find: async () => null,
    reserve: vi.fn<Store["reserve"]>(),
    confirm: vi.fn<Store["confirm"]>(),
    complete: vi.fn<Store["complete"]>(),
  };
  return { ...h, history, assignments, store, runtime: createResourceRuntime(h.options(store)) };
}

it.each(f.checks)("$name", async ({ now, relation, historical, actor, generation, allowed }) => {
  const h = await seeded();
  h.setInstant(now);
  expect(
    await h.runtime.evaluate(
      f.resource,
      (consult) => consult.relation(relation, f[actor], generation, historical),
      signal,
    ),
  ).toBe(allowed);
});

it("requires real graph evidence for a positive edge and historical authorship", async () => {
  const h = await seeded();
  await h.graph.write([], [h.assignments[1]!], signal);
  expect(
    await h.runtime.evaluate(
      f.resource,
      (consult) => consult.relation("editor", f.assignee, 1),
      signal,
    ),
  ).toBe(false);
  await h.graph.write([], [h.history], signal);
  await expect(
    h.runtime.evaluate(
      f.resource,
      async (consult) => !(await consult.relation("creator", f.assignee, 1, true)),
      signal,
    ),
  ).rejects.toMatchObject({ code: "unavailable" });
});

function upgradedScope(scope: ResourceScope): ResourceScope {
  return {
    ...scope,
    modelId: "new-model",
    modelHash: "b".repeat(64),
    manifestVersion: scope.manifestVersion + 1,
    policyRevision: "v2",
  };
}

it("preserves existing grants for model and policy revisions with the same layout", async () => {
  const h = await seeded();
  h.setInstant(f.expiresAt - 1);
  const compatible: Definition = {
    ...f.definition,
    relations: {
      ...f.definition.relations,
      editor: { ...f.definition.relations.editor!, manage: "publish" },
    },
  };
  const scope = upgradedScope(f.scope);
  const evaluate = (definition: Definition, overrides?: Partial<ResourceScope>) =>
    createResourceRuntime({
      ...h.options(h.store),
      scope: { ...scope, ...overrides },
      definition: () => definition,
    }).evaluate(f.resource, (consult) => consult.relation("editor", f.assignee, 1), signal);
  await expect(evaluate(compatible)).resolves.toBe(true);
  await expect(evaluate({ ...compatible, creatorRelation: "editor" })).rejects.toMatchObject({
    code: "unavailable",
  });
  await expect(evaluate(compatible, { storeId: "different-store" })).rejects.toMatchObject({
    code: "unavailable",
  });
  await expect(
    evaluate({
      ...compatible,
      relations: {
        ...compatible.relations,
        editor: { ...compatible.relations.editor!, assignment: "r_5" },
      },
    }),
  ).rejects.toMatchObject({ code: "unavailable" });
  await expect(
    evaluate({
      ...compatible,
      relations: {
        ...compatible.relations,
        editor: { ...compatible.relations.editor!, kind: "workspace_members" },
      },
    }),
  ).rejects.toMatchObject({ code: "unavailable" });
});

it.skipIf(!process.env.HEIMDALL_TEST_RESOURCE_DATABASE_URL)(
  "quarantines a lost graph reply, validates proof and reopens only after durable audit",
  async () => {
    const pool = new Pool({ connectionString: process.env.HEIMDALL_TEST_RESOURCE_DATABASE_URL });
    try {
      const scope = { ...f.scope, productId: "resources-ts-" + randomUUID() };
      const { workspaceId, incarnation } = f.resource;
      const other = { ...f.resource, workspaceId: "south" };
      for (const workspace of [workspaceId, other.workspaceId]) {
        await pool.query(
          `INSERT INTO heimdall_managed.workspaces
           (product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at)
           VALUES ($1,$2,$3,$3,'active',false,1,1)`,
          [scope.productId, scope.environment, workspace],
        );
        for (const user of [f.creator, f.assignee]) {
          await pool.query(
            `INSERT INTO heimdall_managed.membership_generations
             (product_id,environment,workspace_id,identity_hash,generation,active)
             VALUES ($1,$2,$3,sha256(convert_to($4,'UTF8')),1,true)`,
            [scope.productId, scope.environment, workspace, user],
          );
        }
      }
      const h = harness(scope);
      const store = createResourceStore(pool);
      const runtime = createResourceRuntime(h.options(store));
      await runtime.ready(signal);
      const create: Mutation = {
        actor: f.creator,
        kind: "initialize",
        incarnation,
        idempotencyKey: "create",
        expiresAt: 100,
      };
      await runtime.mutate(f.resource, create, signal);
      await runtime.mutate(other, { ...create, idempotencyKey: "create-south" }, signal);
      const check = (resource: Incarnation) =>
        runtime.evaluate(resource, (consult) => consult.relation("creator", f.creator, 1), signal);
      await expect(check(f.resource)).resolves.toBe(true);
      await expect(
        runtime.resolve(workspaceId, f.resource.type, incarnation, signal),
      ).resolves.toEqual({
        workspaceId,
        type: f.resource.type,
        id: f.resource.id,
      });
      h.setIncarnation("external-reuse");
      await expect(
        runtime.resolve(workspaceId, f.resource.type, incarnation, signal),
      ).resolves.toBeNull();
      h.setIncarnation(incarnation);
      await expect(
        runtime.mutate(
          { ...f.resource, id: "duplicate" },
          { ...create, idempotencyKey: "duplicate" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(check(f.resource)).resolves.toBe(true);

      h.failRead(true);
      await expect(runtime.mutate(f.resource, grant, signal)).rejects.toMatchObject({
        code: "unavailable",
      });
      h.failRead(false);
      await expect(check(f.resource)).resolves.toBe(true);
      h.loseReply(true);
      const unknown = await runtime
        .mutate(f.resource, grant, signal)
        .catch((error: unknown) => error);
      const id = operationKey(scope, grant);
      expect(unknown).toMatchObject({ code: "outcome_unknown", operationId: id });
      h.loseReply(false);
      const restarted = createResourceRuntime(h.options(createResourceStore(pool)));
      const upgraded = createResourceRuntime({ ...h.options(store), scope: upgradedScope(scope) });
      await expect(
        upgraded.recover(workspaceId, id, f.creator, "proof", signal),
      ).rejects.toMatchObject({ code: "unavailable" });
      await expect(restarted.mutate(f.resource, grant, signal)).rejects.toMatchObject({
        code: "outcome_unknown",
        operationId: id,
      });
      await expect(
        restarted.mutate(f.resource, { ...grant, expiresAt: 101 }, signal),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(check(f.resource)).rejects.toMatchObject({ code: "unavailable" });
      await expect(
        restarted.mutate(f.resource, { ...grant, idempotencyKey: "competing" }, signal),
      ).rejects.toMatchObject({ code: "unavailable" });
      await expect(check(other)).resolves.toBe(true);
      await expect(
        restarted.recover(workspaceId, id, f.creator, "proof", signal),
      ).rejects.toMatchObject({
        code: "unavailable",
      });
      await expect(
        restarted.recover(other.workspaceId, id, f.creator, "proof", signal),
      ).rejects.toMatchObject({ code: "not_found" });
      const graphEdge = edge(
        scope,
        f.resource,
        f.definition,
        "editor",
        generationSubject(scope, workspaceId, f.assignee, 1),
      );
      await h.graph.write([], [graphEdge], signal);
      h.verifyProof(true);
      await expect(
        restarted.recover(workspaceId, id, f.creator, "proof", signal),
      ).rejects.toMatchObject({
        code: "unavailable",
      });
      await h.graph.write([graphEdge], [], signal);
      h.failAudit(true);
      await expect(
        restarted.recover(workspaceId, id, f.creator, "proof", signal),
      ).rejects.toMatchObject({
        code: "audit_unavailable",
      });
      await expect(check(f.resource)).rejects.toMatchObject({ code: "unavailable" });
      h.failAudit(false);
      await expect(restarted.recover(workspaceId, id, f.creator, "proof", signal)).resolves.toEqual(
        {
          operationId: id,
          status: "confirmed",
        },
      );
      expect(h.audits.at(-1)).toMatchObject({
        operationId: id,
        stage: "recovery",
        status: "confirmed",
      });
      expect(h.proofs.at(-1)).toMatchObject({ scope, resource: f.resource, operationId: id });
      await expect(restarted.mutate(f.resource, grant, signal)).resolves.toEqual({
        operationId: id,
        status: "confirmed",
      });

      await expect(upgraded.mutate(f.resource, grant, signal)).rejects.toMatchObject({
        code: "conflict",
      });
      const canEdit = () =>
        upgraded.evaluate(
          f.resource,
          (consult) => consult.relation("editor", f.assignee, 1),
          signal,
        );
      await expect(canEdit()).resolves.toBe(true);
      await upgraded.mutate(
        f.resource,
        {
          actor: f.creator,
          kind: "revoke",
          incarnation,
          relation: "editor",
          target: f.assignee,
          idempotencyKey: "revoke",
        },
        signal,
      );
      await expect(canEdit()).resolves.toBe(false);

      await upgraded.mutate(
        f.resource,
        { actor: f.creator, kind: "retire", incarnation, idempotencyKey: "retire" },
        signal,
      );
      await expect(check(f.resource)).resolves.toBe(false);
      await expect(
        runtime.resolve(workspaceId, f.resource.type, incarnation, signal),
      ).resolves.toBeNull();
      h.setIncarnation("created-2");
      await expect(check(f.resource)).resolves.toBe(false);
      await runtime.mutate(
        f.resource,
        { ...create, idempotencyKey: "create-again", incarnation: "created-2" },
        signal,
      );
      const newGrant = await runtime.evaluate(
        f.resource,
        (consult) => consult.relation("editor", f.assignee, 1),
        signal,
      );
      expect(newGrant).toBe(false);
    } finally {
      await pool.end();
    }
  },
);
