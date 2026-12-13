import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import {
  captureResourceManagement,
  createManagedResources,
} from "../src/internal/resource-runtime.js";
import { compileTenantModel } from "../src/internal/tenant-model.js";
import type { ResourceManagementOptions } from "../src/resource-administration.js";

const binding = { productId: "ledger", manifestVersion: 1, clientKey: "web" };
const manifest: Parameters<typeof compileTenantModel>[0] = {
  schemaVersion: 1,
  productId: binding.productId,
  version: binding.manifestVersion,
  clients: { web: { redirectUris: ["https://app.example/callback"] } },
  permissions: ["document.manage"],
  roles: { owner: ["document.manage"] },
  ownerRole: "owner",
  delegation: {},
  resources: {
    document: {
      relations: {
        author: { kind: "user", manage: "share" },
        viewer: { kind: "workspace_members", manage: "share" },
      },
      permissions: { share: [["workspace:document.manage"]] },
    },
  },
};
const artifact = compileTenantModel(manifest, binding);

it("validates and snapshots resource declarations without graph I/O", async () => {
  const creators = { document: "author" };
  const options: ResourceManagementOptions = {
    lookup: async () => "lifetime",
    creatorRelations: creators,
  };
  const config = captureResourceManagement(options, manifest, artifact)!;
  creators.document = "viewer";
  const definition = config.definition("document");
  expect(definition?.creatorRelation).toBe("author");
  expect(definition?.relations.author).toEqual({
    kind: "user",
    assignment: "r_0",
    manage: "share",
  });
  expect(definition?.relations.viewer).toMatchObject({
    kind: "workspace_members",
    assignment: "r_1",
    manage: "share",
  });
  expect(() => captureResourceManagement(options, manifest, artifact)).toThrow("invalid_argument");
  expect(() =>
    captureResourceManagement(
      { lookup: options.lookup, creatorRelations: { other: "author" } },
      manifest,
      artifact,
    ),
  ).toThrow("invalid_argument");

  const connect = vi.fn<Pool["connect"]>();
  await expect(
    createManagedResources(
      config,
      {
        pool: { connect } as unknown as Pool,
        scope: {
          productId: binding.productId,
          environment: "test",
          modelId: "model",
          storeId: "store",
          modelHash: "b".repeat(64),
          manifestVersion: 1,
        },
        graph: {
          checkMembership: async () => true,
          hasTuple: async () => false,
          checkTuple: async () => false,
          async writeTuples() {},
        },
        actors: { verify: async () => "", authorize: async () => false, async audit() {} },
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: "invalid_argument" });
  expect(connect).not.toHaveBeenCalled();
});

it("requires authorization and quiescence as separate recovery options", () => {
  const lookup = vi.fn<ResourceManagementOptions["lookup"]>();
  const authorizeRecovery = vi.fn<NonNullable<ResourceManagementOptions["authorizeRecovery"]>>();
  const verifyQuiescence = vi.fn<NonNullable<ResourceManagementOptions["verifyQuiescence"]>>();
  const disabled = captureResourceManagement({ lookup }, manifest, artifact)!;
  expect(disabled.authorizeRecovery).toBeUndefined();
  expect(() =>
    captureResourceManagement({ lookup, authorizeRecovery }, manifest, artifact),
  ).toThrow("invalid_argument");
  expect(() => captureResourceManagement({ lookup, verifyQuiescence }, manifest, artifact)).toThrow(
    "invalid_argument",
  );
  const enabled = captureResourceManagement(
    { lookup, authorizeRecovery, verifyQuiescence },
    manifest,
    artifact,
  )!;
  expect(enabled.authorizeRecovery).toBe(authorizeRecovery);
  expect(enabled.verifyQuiescence).toBe(verifyQuiescence);
  expect(lookup).not.toHaveBeenCalled();
  expect(authorizeRecovery).not.toHaveBeenCalled();
  expect(verifyQuiescence).not.toHaveBeenCalled();
});
