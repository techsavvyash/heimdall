import { withProduct } from "./lab.mjs";
import { authorityOptions } from "./authority-host.mjs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
const administration = [
  ...[
    "initialize",
    "read",
    "create",
    "set",
    "update",
    "retire",
    "assign",
    "unassign",
    "recover",
    "preview",
    "migrate",
  ].map((a) => "role_policy." + a),
  ...["initialize", "grant", "revoke", "retire", "recover"].map((a) => "resource." + a),
  "resources.list",
  "workspaces.list",
  "workspace.member",
];

export function policyOptions(lab) {
  const configured = authorityOptions(lab);
  for (const client of configured.authority.clients) {
    if (client.principals.includes("human"))
      client.administration = [...client.administration, ...administration];
  }
  const { permissions, roles, resources } = configured.manifest;
  const document = {
    schemaVersion: 1,
    attributes: {
      "resource.amount": { type: "integer", source: "perCall" },
      "actor.limit": { type: "integer", source: "resolver" },
    },
    permissions: {
      approve: {
        allOf: [
          { workspace: "invoice.approve" },
          { not: { relation: { name: "author", subject: "actor" } } },
          { lessThanOrEqual: [{ attribute: "resource.amount" }, { attribute: "actor.limit" }] },
        ],
      },
      manage: { workspace: "members.manage" },
    },
  };
  configured.policyStack = {
    document,
    declarations: {
      actions: Object.keys(resources.expense.permissions),
      workspacePermissions: permissions,
      roles: Object.keys(roles),
      relations: Object.keys(resources.expense.relations),
    },
  };
  return configured;
}

export async function setup(ctx) {
  const { lab, a, b, workspace, create, user, host } = ctx;
  const south = await create();
  Object.assign(host, {
    limits: { [lab.users.reader.id]: 75, [lab.users.operator.id]: 100 },
    records: {},
    drained: {},
  });
  const scoped = (client, op, input, expected, actor = "operator", context = workspace) =>
    client.call("policy." + op, { actor, workspace: context, input }, expected);
  const role = (...args) => scoped(args[0], "roles." + args[1], ...args.slice(2));
  const roleInitializations = [];
  for (const w of [workspace, south]) {
    const input = { idempotencyKey: randomUUID() };
    const initialized = await role(a, "initialize", input, undefined, "operator", w);
    assert.equal(initialized.status, "confirmed");
    roleInitializations.push(initialized.operationId);
    assert.equal(
      initialized.revision,
      (await role(b, "read", undefined, undefined, "operator", w)).revision,
    );
  }
  const reader = await user("reader", ["viewer"]);
  return { ...ctx, south, scoped, role, reader, roleInitializations };
}

// Each manifest uses a fresh model and database. The public SDK runtimes
// compile the manifest again and verify the model before accepting requests.
export async function withPolicyProfile(lab, processMode, manifest, environment, run) {
  const expected = JSON.parse(
    execFileSync(
      processMode ? "/app/model-compiler" : "go",
      processMode ? [] : ["run", "-mod=readonly", "./testdata/model-compiler"],
      {
        ...(processMode ? {} : { cwd: new URL("../../sdk/go/", import.meta.url) }),
        input: JSON.stringify(manifest),
        encoding: "utf8",
        timeout: 60_000,
        stdio: ["pipe", "pipe", "pipe"],
      },
    ),
  );
  const graph = await lab.graph.sibling("ledger", { manifest, expected });
  const options = {
    ...lab.options,
    manifest,
    config: { ...lab.options.config, environment, openfga: graph.openfga },
  };
  return withProduct(
    {
      stack: lab.stack,
      graph,
      paths: lab.paths,
      report: lab.report,
      f: lab.f,
      users: lab.users,
      options,
    },
    async (peer) => {
      await peer.db.activate();
      await peer.db.activateAuthority();
      await peer.db.activatePolicies();
      return run(peer);
    },
  );
}
