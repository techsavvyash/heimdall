import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { expect, it } from "vitest";
import type { HeimdallError } from "../src/internal/errors.js";
import { postgresRolePolicyStore } from "../src/internal/rolepolicy/postgres.js";
import { createRolePolicy } from "../src/internal/rolepolicy/service.js";
import { membershipTuple } from "../src/internal/rolepolicy/tuples.js";
import type { Ports, Scope, Tuple } from "../src/internal/rolepolicy/types.js";
import { compileTenantModel } from "../src/internal/tenant-model.js";

const dbURL = process.env.HEIMDALL_ROLEPOLICY_TEST_DATABASE_URL;
const fgaURL = process.env.HEIMDALL_ROLEPOLICY_TEST_OPENFGA_URL;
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
};

it.skipIf(!dbURL || !fgaURL)(
  "publishes isolated usersets and keeps a lost graph reply gated in PostgreSQL",
  async () => {
    if (new URL(dbURL!).hostname !== "127.0.0.1" || new URL(fgaURL!).hostname !== "127.0.0.1")
      throw new Error("The role policy test requires isolated loopback services");
    const pool = new Pool({ connectionString: dbURL });
    const signal = AbortSignal.timeout(15_000);
    const { scope, actor, target } = fixture;
    const smokeScope = { ...scope, productId: "role_live_" + randomUUID().replaceAll("-", "") };
    const south = { ...smokeScope, workspaceId: "south" };
    const manifest = structuredClone(fixture.defaultManifest);
    manifest.productId = smokeScope.productId;
    manifest.workspaceRoleControls = {
      editPredefined: true,
      customRoles: {
        enabled: true,
        allowedPermissions: ["document.read"],
        assignmentRoles: ["owner"],
      },
    };
    manifest.resources = {
      document: { relations: {}, permissions: { read: [["workspace:document.read"]] } },
    };
    const compiled = compileTenantModel(manifest, {
      productId: smokeScope.productId,
      clientKey: "web",
      manifestVersion: 1,
    });

    async function fga<T>(path: string, body: unknown): Promise<T> {
      const response = await fetch(fgaURL + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(process.env.HEIMDALL_ROLEPOLICY_TEST_OPENFGA_KEY
            ? { authorization: "Bearer " + process.env.HEIMDALL_ROLEPOLICY_TEST_OPENFGA_KEY }
            : {}),
        },
        redirect: "error",
        body: JSON.stringify(body),
        signal,
      });
      if (!response.ok)
        throw new Error(`OpenFGA ${path} returned ${response.status} ${await response.text()}`);
      return (await response.json()) as T;
    }
    async function edge(storeId: string, modelId: string, writes: Tuple[], deletes: Tuple[] = []) {
      return fga("/stores/" + storeId + "/write", {
        authorization_model_id: modelId,
        ...(writes.length ? { writes: { tuple_keys: writes } } : {}),
        ...(deletes.length ? { deletes: { tuple_keys: deletes } } : {}),
      });
    }
    try {
      await pool.query(
        `INSERT INTO heimdall_managed.workspaces (product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at)
       VALUES ($1,$2,$3,'North','active',false,0,0),($1,$2,$4,'South','active',false,0,0)`,
        [smokeScope.productId, smokeScope.environment, smokeScope.workspaceId, south.workspaceId],
      );
      const { id: storeId } = await fga<{ id: string }>("/stores", { name: "role-policy-86" });
      const { authorization_model_id: modelId } = await fga<{ authorization_model_id: string }>(
        "/stores/" + storeId + "/authorization-models",
        compiled.model,
      );
      const path = "/stores/" + storeId;
      const { roles, permissions, resources } = compiled;
      const binding = { modelId, storeId, modelHash: compiled.modelHash, manifestVersion: 1 };
      const store = postgresRolePolicyStore(pool);
      const pins = new Map([[modelId, binding]]);
      const object = "workspace:" + smokeScope.workspaceId;
      const resource = "resource_document:doc";
      await edge(storeId, modelId, [
        { user: actor, object, relation: "member" },
        { user: actor, object, relation: roles.owner!.assignment },
        { user: target, object, relation: "member" },
        { user: target, object, relation: roles.editor!.assignment },
        { user: target, object: "workspace:south", relation: "member" },
        { user: target, object: "workspace:south", relation: roles.editor!.assignment },
        { user: object, object: resource, relation: "parent" },
      ]);

      const audit: string[] = [];
      let lose = false;
      let generation = 1;
      let quiescent = false;
      const ports: Ports = {
        store,
        authorize: async () => true,
        generation: async (_scope, user) => (user === actor ? 1 : generation),
        hasRole: async (_scope, user, role) => user === actor && role === "owner",
        canGrant: async () => true,
        apply: async (_scope, pin, changes) => {
          expect(pin).toEqual(pins.get(pin.modelId));
          await edge(
            storeId,
            pin.modelId,
            changes.filter((change) => change.present).map((change) => change.tuple),
            changes.filter((change) => !change.present).map((change) => change.tuple),
          );
          if (lose) throw new Error("committed write reply lost");
        },
        matches: async (_scope, _pin, changes) => {
          for (const change of changes) {
            const { tuples } = await fga<{ tuples: { key: Tuple }[] }>(path + "/read", {
              tuple_key: change.tuple,
              consistency: "HIGHER_CONSISTENCY",
            });
            if (
              tuples.some(
                ({ key }) =>
                  key.user === change.tuple.user &&
                  key.object === change.tuple.object &&
                  key.relation === change.tuple.relation,
              ) !== change.present
            )
              return false;
          }
          return true;
        },
        audit: async (_scope, event) => {
          audit.push(event.phase);
        },
        verifyQuiescence: async () => quiescent,
      };
      const api = createRolePolicy({ binding, mapping: compiled.rolePolicy! }, ports);
      async function allowed(inScope: Scope, scopeObject: string, relation: string) {
        const { allowed } = await fga<{ allowed: boolean }>(path + "/check", {
          authorization_model_id: modelId,
          tuple_key: { user: target, object: scopeObject, relation },
          consistency: "HIGHER_CONSISTENCY",
          ...(generation
            ? { contextual_tuples: { tuple_keys: [membershipTuple(inScope, target, generation)] } }
            : {}),
        });
        return allowed;
      }
      await expect(store.ready(smokeScope, binding, signal)).rejects.toThrow("unavailable");
      await api.initialize(smokeScope, actor, { idempotencyKey: "init" }, signal);
      await api.initialize(south, actor, { idempotencyKey: "init" }, signal);
      const publish = permissions["document.publish"]!;
      expect(await allowed(smokeScope, object, publish)).toBe(false);
      const first = await api.set(
        smokeScope,
        actor,
        {
          expectedRevision: 1,
          idempotencyKey: "enable",
          role: "editor",
          permission: "document.publish",
          enabled: true,
        },
        signal,
      );
      expect(first.revision).toBe(2);
      expect(await allowed(smokeScope, object, publish)).toBe(true);
      expect(await allowed(south, "workspace:south", publish)).toBe(false);
      await edge(storeId, modelId, [
        { user: target, object, relation: roles.publisher!.assignment },
      ]);
      await api.set(
        smokeScope,
        actor,
        {
          expectedRevision: 2,
          idempotencyKey: "disable",
          role: "editor",
          permission: "document.publish",
          enabled: false,
        },
        signal,
      );
      expect(await allowed(smokeScope, object, publish)).toBe(true);

      await edge(
        storeId,
        modelId,
        [],
        [{ user: target, object, relation: roles.editor!.assignment }],
      );
      const created = await api.create(
        smokeScope,
        actor,
        {
          expectedRevision: 3,
          idempotencyKey: "custom",
          name: "Reviewer",
          permissions: ["document.read"],
        },
        signal,
      );
      expect(await allowed(smokeScope, resource, resources!.document!.permissions.read!)).toBe(
        false,
      );
      lose = true;
      const failed = await api
        .assign(
          smokeScope,
          actor,
          {
            expectedRevision: 4,
            idempotencyKey: "assign",
            roleId: created.roleId!,
            target,
          },
          signal,
        )
        .catch((error: unknown) => error as HeimdallError);
      expect(failed).toMatchObject({ code: "outcome_unknown" });
      await expect(store.ready(smokeScope, binding, signal)).rejects.toThrow("unavailable");
      await expect(store.ready(south, binding, signal)).resolves.toBeUndefined();
      await expect(
        pool.query(
          "UPDATE heimdall_managed.workspaces SET mutation_blocked=false WHERE product_id=$1 AND workspace_id=$2",
          [smokeScope.productId, smokeScope.workspaceId],
        ),
      ).rejects.toMatchObject({ code: "55000" });

      const ids = failed.operationId!;
      await expect(api.recover(smokeScope, actor, ids, "proof", signal)).rejects.toThrow(
        "unavailable",
      );
      quiescent = true;
      expect((await api.recover(smokeScope, actor, ids, "proof", signal)).revision).toBe(5);
      expect(await allowed(smokeScope, resource, resources!.document!.permissions.read!)).toBe(
        true,
      );
      generation = 0;
      expect(await allowed(smokeScope, resource, resources!.document!.permissions.read!)).toBe(
        false,
      );
      generation = 2;
      expect(await allowed(smokeScope, resource, resources!.document!.permissions.read!)).toBe(
        false,
      );
      expect(audit.filter((phase) => phase === "confirmed")).toHaveLength(6);
      lose = false;
      await api.set(
        smokeScope,
        actor,
        {
          expectedRevision: 5,
          idempotencyKey: "again",
          role: "editor",
          permission: "document.publish",
          enabled: true,
        },
        signal,
      );
      const candidateManifest = structuredClone(manifest);
      candidateManifest.version = 2;
      candidateManifest.workspaceRoleControls!.editPredefined = false;
      const candidate = compileTenantModel(candidateManifest, {
        productId: smokeScope.productId,
        clientKey: "web",
        manifestVersion: 2,
      });
      const { authorization_model_id: candidateId } = await fga<{ authorization_model_id: string }>(
        path + "/authorization-models",
        candidate.model,
      );
      const candidateBinding = {
        storeId,
        modelId: candidateId,
        modelHash: candidate.modelHash,
        manifestVersion: 2,
      };
      pins.set(candidateId, candidateBinding);
      const maintenance = createRolePolicy(
        { binding: candidateBinding, mapping: candidate.rolePolicy! },
        ports,
      );
      await expect(maintenance.preview(smokeScope, actor, signal)).resolves.toMatchObject({
        revision: 6,
        removedAdjustments: [{ role: "editor", permission: "document.publish" }],
      });
      await expect(
        maintenance.migrate(
          smokeScope,
          actor,
          { expectedRevision: 6, idempotencyKey: "migrate", proof: "drained" },
          signal,
        ),
      ).resolves.toMatchObject({ revision: 7, status: "confirmed" });
      await expect(store.ready(smokeScope, candidateBinding, signal)).resolves.toBeUndefined();
      await expect(store.ready(smokeScope, binding, signal)).rejects.toThrow("unavailable");
      await expect(
        ports.matches(
          smokeScope,
          candidateBinding,
          [
            {
              tuple: { user: object + "#" + roles.editor!.assignment, object, relation: "ap_0" },
              before: true,
              present: false,
            },
          ],
          signal,
        ),
      ).resolves.toBe(true);
    } finally {
      await pool.end();
    }
  },
  20_000,
);
