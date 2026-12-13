import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { approve, read } from "./authority-host.mjs";
const key = () => ({ idempotencyKey: randomUUID() });
export async function roles(ctx) {
  const { lab, a, b, role, south, workspace, host, can, reader, humanExecution, bind, auth } = ctx;
  const target = { issuer: lab.stack.issuer, subject: lab.users.reader.id };
  const adjust = { role: "viewer", permission: "invoice.approve", enabled: true };
  const version = async () => (await role(a, "read")).revision;
  assert.equal(await version(), 1);
  await role(b, "set", { ...adjust, ...key(), expectedRevision: 1 }, "forbidden", "reader");
  await role(
    b,
    "set",
    { ...adjust, ...key(), permission: "invoice.delete", expectedRevision: 1 },
    "invalid_argument",
  );
  const limited = humanExecution("reader", reader, { targets: [read] });
  await bind(limited);
  await auth(limited, "limited");
  await can("limited", read, true);
  const results = await Promise.all(
    [a, b].map((p) =>
      role(p, "set", { ...adjust, ...key(), expectedRevision: 1 }, [
        undefined,
        "conflict",
        "unavailable",
      ]),
    ),
  );
  assert.equal(results.filter((r) => r.status === "confirmed").length, 1);
  assert.equal(results.filter((r) => r.refused).length, 1);
  assert.equal(await version(), 2);
  await role(b, "set", { ...adjust, ...key(), enabled: false, expectedRevision: 1 }, "conflict");
  await can("reader", approve, true);
  await can("limited", approve, false);
  await can("operator", approve, true, { context: south });
  assert.equal((await role(b, "read", undefined, undefined, "operator", south)).revision, 1);
  const reset = { ...adjust, ...key(), expectedRevision: 2, enabled: false };
  lab.graph.inject("lost-write");
  const { operationId } = await role(a, "set", reset, "outcome_unknown");
  await role(b, "read", undefined, "unavailable");
  await role(b, "recover", { operationId, proof: randomUUID() }, "unavailable");
  const proof = randomUUID();
  host.drained[operationId] = proof;
  const recovered = await role(b, "recover", { operationId, proof });
  assert.equal(recovered.revision, 3);
  assert.equal((await role(a, "set", reset)).operationId, operationId);
  await can("reader", approve, false);
  const create = {
    ...key(),
    name: "Reviewer",
    permissions: ["invoice.approve"],
    expectedRevision: 3,
  };
  const created = await role(a, "create", create);
  assert.deepEqual(await role(b, "create", create), created);
  const roleId = created.roleId;
  const assign = { ...key(), target, roleId, expectedRevision: 4 };
  await role(a, "assign", { ...assign, expectedRevision: 1 }, "not_found", "operator", south);
  await role(b, "assign", assign);
  await can("reader", approve, true);
  await role(a, "retire", { roleId, ...key(), expectedRevision: 5 }, "conflict");
  await role(a, "update", { roleId, ...key(), permissions: ["invoice.read"], expectedRevision: 5 });
  await can("reader", approve, false);
  await role(b, "unassign", { ...assign, ...key(), expectedRevision: 6 });
  await role(a, "retire", { roleId, ...key(), expectedRevision: 7 });
  assert.equal(await version(), 8);
  assert.equal((await role(b, "read")).roles.length, 0);
  assert.equal((await role(b, "read", undefined, undefined, "operator", south)).revision, 1);
  const enable = await role(b, "set", { ...adjust, ...key(), expectedRevision: 8 });
  assert.equal(enable.revision, 9);
  await can("reader", approve, true, { context: workspace });
  await can("limited", approve, false);
}
