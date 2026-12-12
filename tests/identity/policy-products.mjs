import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { login, openPair, withProduct } from "./lab.mjs";
import { policyOptions } from "./policy-host.mjs";

const target = "shared-42";
const viewer = "reader";
const save = (p, workspace, expected) =>
  p.call("product.save", { actor: viewer, workspace, target, key: randomUUID() }, expected);
const read = (p, workspace, expected) =>
  p.call("product.read", { actor: viewer, workspace, target }, expected);
const readValue = async (p, workspace, value) =>
  assert.deepEqual(await read(p, workspace), { value });
const add = async (p, lab, workspace, role) =>
  p.call("add", {
    actor: "operator",
    workspace,
    target: lab.users.reader.id,
    roles: [role],
    key: randomUUID(),
  });
const ledgerState = async (lab, workspace) => {
  const { rows } = await lab.sql.query(
    `SELECT version,
  (SELECT count(*)::int FROM ledger.jobs WHERE workspace_id=$1 AND invoice_id=$2) AS jobs,
  (SELECT count(*)::int FROM ledger.uses WHERE workspace_id=$1 AND invoice_id=$2) AS uses
  FROM ledger.invoices WHERE workspace_id=$1 AND invoice_id=$2`,
    [workspace, target],
  );
  assert.equal(rows.length, 1);
  return rows[0];
};

async function fixedAndLimited(ctx) {
  const { a, b, lab, workspace, south, reader } = ctx;
  const configured = policyOptions(lab);
  configured.policyStack.clients = configured.authority.clients
    .filter((c) => c.principals.includes("human"))
    .map((c) => ({
      clientId: c.clientId,
      principals: ["human"],
      modes: ["independent"],
      permissions: [
        { permission: "invoice.read" },
        { permission: "invoice.approve", requiredScope: "report.read" },
      ],
    }));
  delete configured.authority;
  configured.fixedWorkspace = workspace;
  for (const language of [a.language, b.language]) {
    const process = lab.open(language);
    try {
      await process.call("init", { options: configured, effect: language === b.language });
      await process.call("authenticate", { actor: viewer, credential: reader });
      await readValue(process, undefined, "510");
      await process.call("authenticate", { actor: viewer, credential: reader });
      await read(process, south, "forbidden");
      await process.call("authenticate", { actor: viewer, credential: reader });
      await save(process, workspace, "forbidden");
      await process.call("authenticate", { actor: viewer, credential: reader });
      assert.deepEqual(await process.call("policy.permissions", { workspace, actor: viewer }), {
        permissions: ["invoice.read"],
      });
    } finally {
      await process.close();
    }
  }
}

// Use separate processes and unique request IDs. A stale menu is deliberately
// left visible, then a new request arrives immediately after acknowledged removal.
export async function editable(ctx) {
  const { lab, workspace, south, a, b } = ctx;
  await lab.sql.query(
    "INSERT INTO ledger.invoices(workspace_id,invoice_id,total_cents) VALUES ($1,$3,510),($2,$3,840)",
    [workspace, south, target],
  );
  assert.equal((await add(a, lab, south, "viewer")).status, "confirmed");
  await readValue(b, workspace, "510");
  await readValue(b, south, "840");
  await fixedAndLimited(ctx);
  const menu = await ctx.scoped(a, "permissions", undefined, undefined, viewer);
  assert(menu.permissions.includes("invoice.approve"));
  assert.deepEqual(await ledgerState(lab, workspace), { version: 1, jobs: 0, uses: 0 });
  const { receipt } = await save(b, workspace);
  assert.deepEqual(await ledgerState(lab, workspace), { version: 2, jobs: 1, uses: 0 });
  // Product-owned confirmation is the only operation that records a use.
  const result = await lab.sql.query(
    "INSERT INTO ledger.uses SELECT workspace_id,invoice_id,operation_id FROM ledger.jobs WHERE workspace_id=$1 AND invoice_id=$2 AND operation_id=$3",
    [workspace, target, receipt],
  );
  assert.equal(result.rowCount, 1);
  await save(b, south, "forbidden");
  return async () => {
    await ctx.member("remove", lab.users.reader.id);
    await save(b, workspace, "forbidden");
    assert.deepEqual(await ledgerState(lab, workspace), { version: 2, jobs: 1, uses: 1 });
    await read(b, workspace, "forbidden");
    await readValue(b, south, "840");
    assert.deepEqual(await ledgerState(lab, south), { version: 1, jobs: 0, uses: 0 });
  };
}

async function otherProduct(parent, productId, environment, { project, web }, run) {
  const { stack, paths, report, f, users } = parent;
  const graph = await parent.graph.sibling(productId);
  const { clientId, clientSecret, redirectUri } = web;
  const options = {
    ...parent.options,
    config: {
      ...parent.options.config,
      productId,
      environment,
      audience: project,
      zitadelProjectId: project,
      clientId,
      manifestVersion: graph.manifest.version,
      openfga: graph.openfga,
    },
    manifest: {
      ...graph.manifest,
      clients: { web: { transportProfile: "loopback", redirectUris: [redirectUri] } },
    },
    clients: [{ clientId, redirectUri, profile: "browser" }],
    clientSecret,
    key: randomBytes(32).toString("base64"),
    cursorKey: randomBytes(32).toString("base64"),
  };
  assert.notEqual(parent.graph.openfga.storeId, graph.openfga.storeId);
  assert.notEqual(parent.options.config.audience, project);
  await withProduct({ stack, graph, paths, report, users, options, f }, async (lab) => {
    await lab.db.activate();
    await lab.db.installProduct();
    await run(lab);
  });
}

async function isolated(lab, ref, support, parentToken) {
  const { a, b } = ref;
  const pair = [a.language, b.language];
  await openPair(lab, pair, async (left, right) => {
    const operator = await login(lab, left, right);
    await left.call(
      "authenticate",
      { actor: "foreign", credential: ref.reader },
      "unauthenticated",
    );
    await right.call("verify", { raw: parentToken }, "unauthenticated");
    const { credential } = await login(lab, right, left, { actor: viewer, user: lab.users.reader });
    await right.call("authenticate", { actor: viewer, credential });
    await b.call("authenticate", { actor: "foreign", credential }, "unauthenticated");
    for (const [name, value] of support
      ? [
          ["North", "North ticket"],
          ["South", "South ticket"],
        ]
      : [
          ["North", "205"],
          ["South", "725"],
        ]) {
      await right.call("authenticate", { actor: "operator", credential: operator.credential });
      const { workspaceId } = await right.call("create", {
        actor: "operator",
        name,
        key: randomUUID(),
      });
      assert(workspaceId);
      await lab.sql.query(
        support
          ? "INSERT INTO support.tickets VALUES($1,$2,$3)"
          : "INSERT INTO ledger.invoices(workspace_id,invoice_id,total_cents) VALUES($1,$2,$3)",
        [workspaceId, target, value],
      );
      await left.call("authenticate", { actor: viewer, credential });
      await read(left, workspaceId, "forbidden");
      assert.equal(
        (await add(right, lab, workspaceId, support ? "reader" : "viewer")).status,
        "confirmed",
      );
      await left.call("authenticate", { actor: viewer, credential });
      await readValue(left, workspaceId, value);
      await read(left, ref.workspace, "forbidden");
      await b.call("authenticate", { actor: viewer, credential: ref.reader });
      await read(b, workspaceId, "forbidden");
    }
  });
}
export async function products(lab, references) {
  const { f } = lab;
  assert.equal((await f.introspect(lab.raw, f.unrelated)).active, false);
  for (const support of [true, false]) {
    const profile = support
      ? { project: f.unrelatedProject, web: f.unrelated }
      : await f.registerPreview();
    await otherProduct(
      lab,
      support ? "support" : "ledger",
      support ? "test" : "preview",
      profile,
      async (peer) => {
        for (const ref of references) {
          await openPair(
            lab,
            ref.pair,
            async (a, b) => {
              await b.call("authenticate", { actor: viewer, credential: ref.reader });
              await isolated(peer, { ...ref, a, b }, support, lab.raw);
            },
            policyOptions(lab),
          );
        }
      },
    );
  }
}
