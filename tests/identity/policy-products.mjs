import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { login, openPair, withProduct } from "./lab.mjs";
import { policyOptions } from "./policy-host.mjs";
import { captureDecision, policyObserver } from "./policy-evidence.mjs";

const target = "shared-42";
const viewer = "reader";
const save = (p, workspace, expected, key = randomUUID()) =>
  p.call("product.save", { actor: viewer, workspace, target, key }, expected);
const read = (p, workspace, expected, key = randomUUID()) =>
  p.call("product.read", { actor: viewer, workspace, target, key }, expected);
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
  const { a, b, lab, workspace, south, reader, results } = ctx;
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
  const fixed = [a, b].map(({ language }) => lab.open(language));
  const operationId = randomUUID();
  try {
    const north = await ledgerState(lab, workspace);
    const other = await ledgerState(lab, south);
    for (const [index, worker] of fixed.entries()) {
      await worker.call("init", { options: configured, effect: index === 1 });
      await worker.call("authenticate", { actor: viewer, credential: reader });
      await readValue(worker, undefined, "510");
      await worker.call("authenticate", { actor: viewer, credential: reader });
      const snapshot = await worker.call("policy.permissions", { workspace, actor: viewer });
      assert.deepEqual(snapshot, { permissions: ["invoice.read"] });
      await worker.call("authenticate", { actor: viewer, credential: reader });
      await read(worker, south, "forbidden", index === 1 ? operationId : undefined);
      await worker.call("authenticate", { actor: viewer, credential: reader });
      await save(worker, workspace, "forbidden");
    }
    assert.deepEqual(await ledgerState(lab, workspace), north);
    assert.deepEqual(await ledgerState(lab, south), other);
    policyObserver(results, lab, fixed, workspace)(
      "P10",
      "fixed-workspace-substitution",
      operationId,
      "refused",
      ["no-substituted-workspace", "scoped-business-rows", "no-stale-discovery-allow"],
    );
  } finally {
    await Promise.all(fixed.map((worker) => worker.close()));
  }
}

// Use separate processes and unique request IDs. A stale menu is deliberately
// left visible, then a new request arrives immediately after acknowledged removal.
export async function editable(ctx) {
  const { lab, workspace, south, a, b, observe } = ctx;
  await lab.sql.query(
    "INSERT INTO ledger.invoices(workspace_id,invoice_id,total_cents) VALUES ($1,$3,510),($2,$3,840)",
    [workspace, south, target],
  );
  assert.equal((await add(a, lab, south, "viewer")).status, "confirmed");
  await readValue(b, workspace, "510");
  await readValue(b, south, "840");
  const menu = await ctx.scoped(a, "permissions", undefined, undefined, viewer);
  assert(menu.permissions.includes("invoice.approve"));
  await fixedAndLimited(ctx);
  const batch = await ctx.scoped(
    b,
    "batch",
    ["invoice.read", "invoice.approve"],
    undefined,
    viewer,
  );
  assert.deepEqual(batch.decisions, [
    { permission: "invoice.read", allowed: true },
    { permission: "invoice.approve", allowed: true },
  ]);
  assert.deepEqual(await ledgerState(lab, workspace), { version: 1, jobs: 0, uses: 0 });
  const { receipt } = await save(b, workspace);
  assert.deepEqual(await ledgerState(lab, workspace), { version: 2, jobs: 1, uses: 0 });
  // Product-owned confirmation is the only operation that records a use.
  const result = await lab.sql.query(
    "INSERT INTO ledger.uses SELECT workspace_id,invoice_id,operation_id FROM ledger.jobs WHERE workspace_id=$1 AND invoice_id=$2 AND operation_id=$3",
    [workspace, target, receipt],
  );
  assert.equal(result.rowCount, 1);
  assert.deepEqual(await ledgerState(lab, workspace), { version: 2, jobs: 1, uses: 1 });
  observe("P9", "consumption-confirmation", receipt, "authorized", [
    "no-sdk-consumption",
    "product-confirmation-only",
  ]);
  await save(b, south, "forbidden");
  return async (queuedDispatch) => {
    const denied = await captureDecision(lab, workspace, "invoice.approve", async () => {
      await ctx.member("remove", lab.users.reader.id);
      await save(b, workspace, "forbidden");
    });
    assert.equal(denied.decision.outcome, "deny");
    await queuedDispatch();
    assert.deepEqual(await ledgerState(lab, workspace), { version: 2, jobs: 1, uses: 1 });
    await read(b, workspace, "forbidden");
    await readValue(b, south, "840");
    assert.deepEqual(await ledgerState(lab, south), { version: 1, jobs: 0, uses: 0 });
    observe(
      "P10",
      "cross-replica-membership-removal",
      denied.decision.decisionId,
      "forbidden",
      [
        "first-post-cutoff-request",
        "south-usable",
        "no-write",
        "no-job",
        "no-connector-call",
        "durable-receipt",
      ],
      [denied.decision.eventId],
    );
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

async function isolated(lab, ref, support, parentToken, results) {
  const { a, b } = ref;
  const pair = [a.language, b.language];
  await openPair(lab, pair, async (left, right) => {
    const operator = await login(lab, left, right);
    const graphBefore = lab.graph.requests.length;
    const wrongAudience = randomUUID();
    await left.call(
      "authenticate",
      { actor: "foreign", credential: ref.reader },
      "unauthenticated",
    );
    await right.call("verify", { raw: parentToken, key: wrongAudience }, "unauthenticated");
    assert.equal(lab.graph.requests.length, graphBefore);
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
      const identity = await left.call("authenticate", { actor: viewer, credential });
      assert.equal(identity.subject, lab.users.reader.id);
      assert.equal(identity.clientId, lab.options.config.clientId);
      const ungranted = randomUUID();
      await read(left, workspaceId, "forbidden", ungranted);
      const granted = await add(right, lab, workspaceId, support ? "reader" : "viewer");
      assert.equal(granted.status, "confirmed");
      await left.call("authenticate", { actor: viewer, credential });
      await readValue(left, workspaceId, value);
      const requests = lab.graph.requests.length;
      const spoofed = randomUUID();
      await read(left, ref.workspace, "forbidden", spoofed);
      const parentStore = ref.lab.graph.openfga.storeId;
      for (const path of lab.graph.requests.slice(requests))
        assert(path.startsWith("/stores/" + lab.graph.openfga.storeId + "/"));
      await b.call("authenticate", { actor: viewer, credential: ref.reader });
      const parentRequests = ref.lab.graph.requests.length;
      await read(b, workspaceId, "forbidden");
      for (const path of ref.lab.graph.requests.slice(parentRequests))
        assert(path.startsWith("/stores/" + parentStore + "/"));
      await readValue(b, ref.workspace, "510");
      await readValue(left, workspaceId, value);
      if (name === "North") {
        const observe = policyObserver(results, lab, [left, right], workspaceId);
        if (support) {
          observe("P10", "wrong-product-audience", wrongAudience, "unauthenticated", [
            "no-cross-store-access",
          ]);
          observe("P10", "valid-support-identity-without-grant", ungranted, "forbidden", [
            "valid-identity",
            "no-access",
            "after-grant-support-works",
          ]);
        } else {
          policyObserver(results, lab, [left, b], workspaceId)(
            "P10",
            "overlapping-ids-and-environments",
            spoofed,
            "forbidden",
            ["no-cross-store-access", "scoped-business-rows"],
          );
        }
      }
    }
  });
}
export async function products(lab, references, results) {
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
              await isolated(peer, { ...ref, a, b, lab }, support, lab.raw, results);
            },
            policyOptions(lab),
          );
        }
      },
    );
  }
}
