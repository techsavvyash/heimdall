import { expect, test } from "vitest";
import {
  createResourcePolicyRegistry,
  type ResourcePolicyOptions,
} from "../src/internal/resource-policy.js";
import {
  actor,
  compilePolicy,
  equal,
  literal,
  relation,
  role,
  workspace,
  type AttributeResolver,
  type CompiledPolicy,
  type Expression,
  type PolicyEvaluation,
} from "../src/policy.js";

const manifest = {
  permissions: ["expense.read"],
  roles: { owner: ["expense.read"] },
  resources: {
    expense: {
      permissions: { read: [["workspace:expense.read"]], update: [["workspace:expense.read"]] },
      relations: { creator: { kind: "user" as const, manage: "update" } },
    },
  },
};
const declarations = {
  actions: ["read", "update", "extra"],
  workspacePermissions: ["expense.read", "expense.extra"],
  roles: ["owner", "unauthorized"],
  relations: ["creator", "other"],
};
const compiled = (permissions: Readonly<Record<string, Expression>>) =>
  compilePolicy(
    {
      schemaVersion: 1,
      attributes: {
        "actor.limit": { source: "resolver", type: "integer" },
        "resource.amount": { source: "perCall", type: "integer" },
      },
      permissions,
    },
    declarations,
  );

test.each([
  { kind: "unknown", permissions: { read: workspace("expense.read"), update: role("owner") } },
  { kind: "expense", permissions: { read: workspace("expense.read") } },
  {
    kind: "expense",
    permissions: { read: workspace("expense.read"), update: role("owner"), extra: role("owner") },
  },
  { kind: "expense", permissions: { read: workspace("expense.extra"), update: role("owner") } },
  {
    kind: "expense",
    permissions: { read: workspace("expense.read"), update: role("unauthorized") },
  },
  { kind: "expense", permissions: { read: workspace("expense.read"), update: relation("other") } },
])(
  "activation refuses resources carrying incompatible declarations %#",
  ({ kind, permissions }) => {
    const policy = compiled(permissions as Record<string, Expression>);
    expect(() => createResourcePolicyRegistry(manifest, { [kind]: { policy } })).toThrow(
      "invalid_argument",
    );
  },
);

test("activation refuses unregistered resolver paths and paths declared as per-call", () => {
  const policy = compiled({ read: workspace("expense.read"), update: role("owner") });
  for (const path of ["actor.unknown", "resource.amount"]) {
    const options: ResourcePolicyOptions = {
      expense: { policy, resolvers: { [path]: () => ({ value: 3 }) } },
    };
    expect(() => createResourcePolicyRegistry(manifest, options)).toThrow("invalid_argument");
  }
});

test("only matching resources and registered lookup references reach a pinned policy", async () => {
  const policy = compiled({
    read: equal(actor.integer("limit"), literal("integer", 10)),
    update: role("owner"),
  });
  const resolvers: Record<string, AttributeResolver> = { "actor.limit": () => ({ value: 25 }) };
  // A registry activates the validated body and never invokes the supplied object's evaluator.
  const supplied: CompiledPolicy = {
    ...policy,
    evaluateBound: async () => ({ allowed: true, bindingDigest: "" }),
  };
  const options = { expense: { policy: supplied, resolvers } };
  const registry = createResourcePolicyRegistry(manifest, options);
  resolvers["actor.limit"] = () => ({ value: 10 });
  options.expense.policy = compiled({ read: workspace("expense.read"), update: role("owner") });
  const expense = registry.get("expense");
  expect(registry.get("missing")).toBeUndefined();
  expect(expense?.digest).toBe(policy.digest);
  const subject = { kind: "human", id: "principal" } as const;
  const input: PolicyEvaluation = {
    actor: subject,
    authority: subject,
    scope: {
      productId: "ledger",
      environment: "test",
      workspaceId: "west",
      resourceType: "expense",
      resourceId: "id",
    },
    resolvers,
  };
  await expect(expense?.evaluate("read", input)).resolves.toMatchObject({
    allowed: false,
    policyDigest: policy.digest,
    bindingDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  await expect(
    expense?.evaluate("read", {
      ...input,
      scope: { ...input.scope, resourceType: "other" },
    }),
  ).rejects.toMatchObject({ code: "invalid_argument" });
});
