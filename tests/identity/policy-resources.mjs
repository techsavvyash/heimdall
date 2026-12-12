import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { read } from "./authority-host.mjs";
import { editable } from "./policy-products.mjs";
import { policyOptions } from "./policy-host.mjs";
import { secret } from "./lab.mjs";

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

export async function resources(ctx, dispatch) {
  const { lab, host, a, b, workspace, can, south, scoped, role } = ctx;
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
    await dispatch(b, "reader", invoice.resource, "unavailable");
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
        return await peer.call(
          "policy.recover",
          { actor: "operator", workspace, input: recovery },
          expected,
          host,
        );
      } finally {
        await peer.close();
      }
    };
    if (fault === "late-write") {
      await restart("unavailable");
      await lab.graph.drain();
    }
    // A matching graph read is insufficient until every old writer has drained.
    await scoped(b, "recover", recovery, "unavailable");
    await scoped(b, "recover", recovery, "not_found", "operator", south);
    host.drained[operationId] = proof;
    await scoped(b, "recover", recovery, "forbidden", "reader");
    await invoice.can(a, "reader", "review", false, undefined, "unavailable");
    const done = await restart();
    assert.deepEqual(done, { operationId, status: "confirmed" });
    assert.deepEqual(await invoice.op(a, "grant", input), done);
    await invoice.can(a, "reader", "review", true);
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
  const { a, b, member, lab, can } = ctx;
  const target = lab.users.reader.id;
  const remove = await editable(ctx);
  await remove();
  await can("reader", read, false);
  await dispatch(b, "reader", invoice.resource, "forbidden");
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
  await invoice.mutation(a, "retire");
  await invoice.can(b, "reader", "review", false);
  const replacement = product(ctx, "invoice", invoice.resource.id);
  await replacement.mutation(b, "initialize");
  await replacement.can(a, "reader", "review", false);
  await invoice.can(b, "reader", "read", false);
  await replacement.can(a, "reader", "read", true);
}
