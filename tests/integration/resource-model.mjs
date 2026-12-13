import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const url = process.env.HEIMDALL_PROBE_OPENFGA_URL;
const key = process.env.HEIMDALL_PROBE_OPENFGA_KEY;
const endpoint = url && new URL(url);
assert(key && endpoint?.origin === url);
const loopback = endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1";
const privateHttpOrigin = process.env.HEIMDALL_PROBE_OPENFGA_PRIVATE_HTTP_ORIGIN;
assert(loopback || endpoint.protocol === "https:" || privateHttpOrigin === url);
assert(
  privateHttpOrigin === undefined || (privateHttpOrigin === url && endpoint.protocol === "http:"),
);
const fixtures = JSON.parse(
  readFileSync(new URL("../../contracts/fixtures/resource-model-v1.json", import.meta.url), "utf8"),
);

async function api(path, body, method = body === undefined ? "GET" : "POST") {
  const result = await fetch(url + path, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  assert(result.ok, `${method} ${path}: ${result.status}`);
  return result.status === 204 ? null : result.json();
}

const results = await Promise.allSettled(
  fixtures.map(async (fixture) => {
    const resources = fixture.expected.resources;
    const names = Object.keys(resources);
    assert.equal(
      names.length,
      1,
      `${fixture.name}: expected one resource, found ${names.join(", ")}`,
    );
    const [resource] = names;
    assert(
      resource === "invoice" || resource === "ticket",
      `${fixture.name}: unsupported resource ${resource}`,
    );
    const isInvoice = resource === "invoice";
    const model = resources[resource];
    const grant = model.relations[isInvoice ? "reviewer" : "collaborator"];
    const userset = model.relations.workspace_viewers;
    const permission = model.permissions[isInvoice ? "review" : "read"];
    assert(
      grant?.assignment && grant.manage && permission,
      `${fixture.name}: missing grant or permission`,
    );
    if (isInvoice) assert(userset?.assignment, `${fixture.name}: missing workspace viewers`);

    const store = await api("/stores", { name: `heimdall-${fixture.name}-${randomUUID()}` });
    const path = `/stores/${store.id}`;
    try {
      const { authorization_model_id: modelId } = await api(
        path + "/authorization-models",
        fixture.expected.model,
      );
      const env = {
        ...process.env,
        HEIMDALL_TEST_MODEL_BINDING: JSON.stringify({
          url,
          storeId: store.id,
          modelId,
          name: fixture.name,
          fixture: "resource",
          ...(loopback && !privateHttpOrigin ? { profile: "loopback" } : {}),
          ...(privateHttpOrigin ? { privateHttpOrigin } : {}),
        }),
      };
      for (const [command, args, cwd] of [
        ["pnpm", ["exec", "vitest", "run", "test/model-binding.live.test.ts"], "sdk/typescript"],
        [
          "go",
          ["test", "-race", "./internal/modelbinding", "-run", "^TestLiveBinding$", "-count=1"],
          "sdk/go",
        ],
      ]) {
        const result = spawnSync(command, args, { env, cwd, encoding: "utf8", timeout: 60000 });
        assert.equal(
          result.status,
          0,
          `Binding failed: ${fixture.name} ${command}\n${result.stdout}\n${result.stderr}`,
        );
      }

      // The public SDK runtime tests compile the ledger-resources manifest.
      if (fixture.name === "ledger-resources") {
        const remote = {
          url,
          storeId: store.id,
          modelId,
          ...(privateHttpOrigin ? { privateHttpOrigin } : {}),
        };
        const runtimeEnv = {
          ...env,
          HEIMDALL_TEST_RESOURCE_RUNTIME: JSON.stringify({ ts: remote, go: remote }),
          HEIMDALL_TEST_PINNED_OPENFGA_KEY: key,
        };
        for (const [command, args, cwd] of [
          [
            "pnpm",
            ["exec", "vitest", "run", "test/runtime.test.ts", "-t", "typed resource"],
            "sdk/typescript",
          ],
          [
            "go",
            ["test", "-race", ".", "-run", "^TestRuntimeResourceCheck$", "-count=1"],
            "sdk/go",
          ],
        ]) {
          const result = spawnSync(command, args, {
            env: runtimeEnv,
            cwd,
            encoding: "utf8",
            timeout: 60000,
          });
          assert.equal(
            result.status,
            0,
            `Runtime failed: ${command}\n${result.stdout}\n${result.stderr}`,
          );
        }
        console.log("Paired public SDK resource checks and discovery verified against OpenFGA");
      }

      const object = model.type + ":" + createHash("sha256").update("a:one").digest("hex");
      const workspace = "workspace:a";
      const membership = (name, parent = workspace) => ({
        object: parent,
        relation: "member",
        user: "user:" + name,
      });
      const role = (name, role) => ({
        ...membership(name),
        relation: fixture.expected.roles[role].assignment,
      });
      const writes = [
        membership("manager"),
        membership("recipient"),
        membership("team"),
        membership("outsider", "workspace:b"),
        role("manager", "owner"),
        { object, relation: grant.assignment, user: "user:recipient" },
        { object, relation: grant.assignment, user: "user:outsider" },
        ...(userset
          ? [
              role("recipient", "viewer"),
              { object, relation: userset.assignment, user: workspace + "#member" },
            ]
          : []),
      ];
      await api(path + "/write", {
        authorization_model_id: modelId,
        writes: { tuple_keys: writes },
      });
      const check = async (name, relation, allowed, parent = true) => {
        const result = await api(path + "/check", {
          authorization_model_id: modelId,
          consistency: "HIGHER_CONSISTENCY",
          tuple_key: { user: "user:" + name, relation, object },
          ...(parent
            ? {
                contextual_tuples: {
                  tuple_keys: [{ user: workspace, relation: "parent", object }],
                },
              }
            : {}),
        });
        assert.equal(result.allowed, allowed, `${fixture.name} ${name} ${relation}`);
      };
      await check("recipient", permission, true);
      const sameIdOtherWorkspace =
        model.type + ":" + createHash("sha256").update("b:one").digest("hex");
      const isolated = await api(path + "/check", {
        authorization_model_id: modelId,
        consistency: "HIGHER_CONSISTENCY",
        tuple_key: { user: "user:recipient", relation: permission, object: sameIdOtherWorkspace },
        contextual_tuples: {
          tuple_keys: [{ user: "workspace:b", relation: "parent", object: sameIdOtherWorkspace }],
        },
      });
      assert.equal(
        isolated.allowed,
        false,
        "same business ID in a different workspace must be isolated",
      );
      await check("recipient", permission, false, false);
      await check("outsider", permission, false);
      await check("manager", grant.manage, true);
      await check("recipient", grant.manage, false);
      if (isInvoice) {
        await check("recipient", model.permissions.approve, false);
        await check("manager", model.permissions.approve, true);
        await check("team", model.permissions.read, true);
        await check("outsider", model.permissions.read, false);
      }
      await api(path + "/write", {
        authorization_model_id: modelId,
        deletes: { tuple_keys: [membership("recipient")] },
      });
      await check("recipient", permission, false);
      console.log(
        `${fixture.name}: TS and Go pinned binding, scope, delegation and fresh revocation verified`,
      );
    } finally {
      await api(path, undefined, "DELETE");
    }
  }),
);

for (const result of results) if (result.status === "rejected") throw result.reason;
