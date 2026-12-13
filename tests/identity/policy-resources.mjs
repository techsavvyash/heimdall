import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { read } from "./authority-host.mjs";
import { editable } from "./policy-products.mjs";
import { policyOptions } from "./policy-host.mjs";
import { secret } from "./lab.mjs";
import { workspaceState } from "./operations-lifecycle-state.mjs";
import { operationReceipts, policyObserver } from "./policy-evidence.mjs";

const ticket = () => ({ idempotencyKey: randomUUID() });
export function product(ctx, type, id = randomUUID()) {
  const { workspace, host, lab } = ctx;
  const key = [workspace, type, id].join("/");
  const incarnation = randomUUID();
  host.records[key] = incarnation;
  const resource = { id, type, incarnation };
  const target = { issuer: lab.stack.issuer, subject: lab.users.reader.id };
  const relation = { relation: "reviewer", target };
  const op = (p, action, input = {}, expected, actor = "operator", permission) =>
    p.call(
      "policy.resource." + action,
      {
        workspace,
        actor,
        name: type,
        target: id,
        permission,
        input: { incarnation, ...input },
      },
      expected,
    );
  const can = async (p, actor, permission, allowed, attributes, error) => {
    const result = await op(p, "can", { attributes }, error, actor, permission);
    if (!error) assert.equal(result.allowed, allowed, "Unexpected managed resource decision");
  };
  const mutation = (p, action, params = {}, expected, actor) =>
    op(p, action, { ...ticket(), ...params }, expected, actor);
  const discover = async (p, actor, permission, allowed, error, input) => {
    const result = await p.call(
      "policy.discover",
      { actor, name: type, target: id, workspace, permission, input },
      error,
    );
    if (!error) assert.deepEqual(result.ids, allowed ? [id] : []);
  };
  return { resource, relation, can, op, mutation, key, discover };
}

export async function resources(ctx, prepare) {
  const { lab, host, a, b, workspace, can, south, scoped, role, observe, results } = ctx;
  const invoice = product(ctx, "invoice");
  const expense = product(ctx, "expense");
  const { relation } = invoice;
  for (const row of [invoice, expense]) {
    const receipt = await row.mutation(a, "initialize");
    assert.equal(receipt.status, "confirmed");
  }
  const ownExpense = product(ctx, "expense");
  host.authors = { [ownExpense.resource.incarnation]: lab.users.reader.id };
  await ownExpense.mutation(b, "initialize", {}, undefined, "reader");
  const amount = (n) => ({ "resource.amount": n });
  await expense.can(b, "operator", "approve", false, amount(50));
  await ownExpense.can(a, "reader", "approve", false, amount(1));
  await ownExpense.can(a, "operator", "approve", true, amount(1));
  await expense.can(a, "reader", "approve", true, amount(75));
  await expense.discover(b, "reader", "approve", true, undefined, amount(75));
  await expense.discover(a, "reader", "approve", false, undefined, amount(76));
  await expense.discover(b, "operator", "approve", false, undefined, amount(1));
  await expense.can(b, "reader", "approve", false, amount(76));
  host.limits[lab.users.reader.id] = 80;
  await expense.can(a, "reader", "approve", true, amount(76));
  delete host.limits[lab.users.reader.id];
  await expense.can(b, "reader", "approve", false, amount(1), "unavailable");
  host.limits[lab.users.reader.id] = 75;
  await expense.can(b, "reader", "approve", false, {}, "forbidden");
  await expense.op(a, "require", { attributes: amount(75) }, undefined, "reader", "approve");
  await expense.op(b, "require", { attributes: amount(76) }, "forbidden", "reader", "approve");
  await invoice.can(b, "reader", "review", false);
  await invoice.mutation(a, "grant", relation, "forbidden", "reader");
  await invoice.mutation(a, "grant", { ...relation, relation: "author" }, "invalid_argument");
  for (const fault of ["late-write", "lost-write"]) {
    await can("limited", read, true);
    const queued = prepare(invoice.resource);
    lab.graph.inject(fault);
    const input = { ...ticket(), ...relation };
    const pending = await invoice.op(a, "grant", input, "outcome_unknown");
    const { operationId } = pending;
    const proof = secret();
    const recovery = { operationId, proof };
    assert.deepEqual(await invoice.op(b, "grant", input, "outcome_unknown"), pending);
    await can("operator", read, false, { error: "unavailable" });
    await can("limited", read, false, { error: "unavailable" });
    await can("operator", read, true, { context: south });
    await scoped(b, "permissions", undefined, "unavailable");
    await scoped(a, "batch", ["invoice.read"], "unavailable");
    await role(b, "read", undefined, "unavailable");
    await a.call("members", { actor: "operator", workspace }, "unavailable");
    await b.call(
      "add",
      {
        actor: "operator",
        workspace,
        target: lab.users.visitor.id,
        roles: ["viewer"],
        key: randomUUID(),
      },
      "unavailable",
    );
    await invoice.can(b, "reader", "review", false, undefined, "unavailable");
    await invoice.discover(a, "reader", "review", false, "unavailable");
    await queued(b, "reader", "unavailable");
    assert.equal((await workspaceState(lab, workspace)).blocked, true);
    if (fault === "lost-write")
      observe("P4", "lost-resource-grant-reply", operationId, "outcome-unknown", [
        "workspace-paused",
        "recovery-reference",
      ]);
    if (fault === "late-write")
      observe("P8", "gated-workspace-interfaces", operationId, "unavailable", [
        "checks-closed",
        "snapshots-closed",
        "discovery-closed",
        "administration-closed",
        "queued-work-closed",
      ]);
    await invoice.mutation(a, "grant", relation, "unavailable");
    await scoped(b, "recover", recovery, "unavailable");
    const restart = async (expected) => {
      const peer = lab.open(b.language);
      try {
        await peer.call("init", { options: policyOptions(lab), effect: true });
        await peer.call(
          "authenticate",
          { actor: "operator", credential: ctx.credential },
          undefined,
          host,
        );
        const response = await peer.call(
          "policy.recover",
          { actor: "operator", workspace, input: recovery },
          expected,
          host,
        );
        return { peer, response };
      } finally {
        await peer.close();
      }
    };
    if (fault === "late-write") {
      const { peer } = await restart("unavailable");
      assert.notEqual(peer.pid, b.pid);
      assert.equal((await workspaceState(lab, workspace)).blocked, true);
      policyObserver(results, lab, [a, peer], workspace)(
        "P8",
        "failed-reconciliation",
        operationId,
        "unavailable",
        ["workspace-closed", "after-restart"],
      );
      const { writes } = await lab.graph.drain();
      assert.equal(writes.tuple_keys.length, 1);
      const [tuple] = writes.tuple_keys;
      const normalized = (key) => ({ ...key, condition: key.condition ?? null });
      assert.deepEqual((await lab.graph.readTuple(tuple)).map(normalized), [normalized(tuple)]);
    }
    // A matching graph read is insufficient until every old writer has drained.
    await scoped(b, "recover", recovery, "unavailable");
    if (fault === "late-write") {
      assert.equal((await workspaceState(lab, workspace)).blocked, true);
      await can("operator", read, true, { context: south });
      observe("P8", "late-graph-writer", operationId, "outcome-unknown", [
        "matching-read-insufficient",
        "north-gate-closed",
        "south-usable",
      ]);
    }
    await scoped(b, "recover", recovery, "not_found", "operator", south);
    host.drained[operationId] = proof;
    await scoped(b, "recover", recovery, "forbidden", "reader");
    await invoice.can(a, "reader", "review", false, undefined, "unavailable");
    const { peer, response: done } = await restart();
    assert.deepEqual(done, { operationId, status: "confirmed" });
    assert.deepEqual(await invoice.op(a, "grant", input), done);
    await invoice.can(a, "reader", "review", true);
    if (fault === "late-write") {
      assert.equal((await workspaceState(lab, workspace)).blocked, false);
      const { productId, environment } = lab.options.config;
      const { rows } = await lab.sql.query(
        `SELECT state,recovery_digest FROM heimdall_resources.operations
         WHERE (product_id,environment,workspace_id,operation_id)=($1,$2,$3,$4)`,
        [productId, environment, workspace, operationId],
      );
      assert.deepEqual(rows, [
        { state: "completed", recovery_digest: createHash("sha256").update(proof).digest("hex") },
      ]);
      const receiptIds = await operationReceipts(lab, workspace, operationId, [
        "resource.grant.intent",
        "resource.grant.recovery",
      ]);
      policyObserver(results, lab, [a, peer], workspace)(
        "P8",
        "verified-graph-quiescence",
        operationId,
        "recovered",
        ["old-writers-drained", "reconciled", "durable-recovery", "safe-reopen"],
        receiptIds,
      );
    }
    await invoice.mutation(b, "revoke", relation);
    await invoice.can(a, "reader", "review", false);
  }
  const expiresAt = Date.now() + 3000;
  await invoice.mutation(a, "grant", { ...relation, expiresAt });
  await invoice.can(b, "reader", "review", true);
  await invoice.discover(a, "reader", "review", true);
  await delay(Math.max(0, expiresAt - Date.now()));
  await invoice.discover(b, "reader", "review", false);
  await invoice.can(b, "reader", "review", false);
  await invoice.mutation(a, "revoke", relation);
  await invoice.mutation(b, "grant", relation);
  await invoice.can(a, "reader", "review", true);
  return { invoice, expense, ownExpense, workspace };
}

export async function lifecycle(ctx, { invoice, expense, ownExpense }, dispatch) {
  const { a, b, member, lab, can, observe, workspace } = ctx;
  const target = lab.users.reader.id;
  const remove = await editable(ctx);
  await remove(() => dispatch(b, "reader", invoice.resource, "forbidden"));
  await can("reader", read, false);
  await invoice.can(b, "reader", "review", false);
  await member("add", target, ["viewer"]);
  await can("reader", read, true);
  // A membership generation expires positive rights, never historical authorship.
  await expense.can(b, "reader", "approve", true, { "resource.amount": 1 });
  await ownExpense.can(b, "reader", "approve", false, { "resource.amount": 1 });
  await invoice.can(b, "reader", "review", false);
  await invoice.discover(a, "reader", "review", false);
  await invoice.mutation(b, "grant", invoice.relation);
  await invoice.can(a, "reader", "review", true);
  const retired = await invoice.mutation(a, "retire");
  assert.equal(retired.status, "confirmed");
  const { productId, environment } = lab.options.config;
  const { type, id, incarnation } = invoice.resource;
  const { rows } = await lab.sql.query(
    `SELECT retired FROM heimdall_resources.incarnations
     WHERE (product_id,environment,workspace_id,resource_type,resource_id,incarnation)=($1,$2,$3,$4,$5,$6)`,
    [productId, environment, workspace, type, id, incarnation],
  );
  assert.deepEqual(rows, [{ retired: true }]);
  await invoice.can(b, "reader", "review", false);
  await invoice.discover(b, "reader", "review", false);
  observe("P4", "resource-retirement", retired.operationId, "retired", ["old-grants-inactive"]);
  const replacement = product(ctx, "invoice", invoice.resource.id);
  assert.notEqual(replacement.resource.incarnation, invoice.resource.incarnation);
  const initialized = await replacement.mutation(b, "initialize");
  assert.equal(initialized.status, "confirmed");
  await replacement.can(a, "reader", "review", false);
  await invoice.can(b, "reader", "read", false);
  await replacement.can(a, "reader", "read", true);
  observe("P4", "resource-business-id-reuse", initialized.operationId, "forbidden", [
    "no-inherited-old-rights",
  ]);
  await member("remove", target);
  const restored = await member("add", target, ["viewer"]);
  await invoice.can(b, "reader", "review", false);
  await replacement.can(b, "reader", "review", false);
  await replacement.discover(b, "reader", "review", false);
  await can("reader", read, true, { context: workspace });
  observe("P4", "restored-member-after-retirement", restored.operationId, "forbidden", [
    "no-reactivated-old-rights",
  ]);
}
