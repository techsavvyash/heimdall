import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { approve, pairLab } from "./authority-host.mjs";
import { matrix } from "./lab.mjs";
import { operationReceipts, policyObserver } from "./policy-evidence.mjs";
import { policyOptions, setup, withPolicyProfile } from "./policy-host.mjs";

const { profiles } = JSON.parse(
  readFileSync(new URL("../../contracts/fixtures/workspace-role-policy.json", import.meta.url)),
);
const op = (expectedRevision, fields) => ({
  idempotencyKey: randomUUID(),
  expectedRevision,
  ...fields,
});

async function roleControls(ctx, results, profile) {
  const { lab, a, b, south, workspace, role, can, roleInitializations } = ctx;
  const target = { issuer: lab.stack.issuer, subject: lab.users.reader.id };
  const observe = policyObserver(
    results,
    lab,
    [a, b],
    workspace,
    "stateful",
    "roles-" + profile.name,
  );
  const edit = { role: "viewer", permission: "invoice.approve", enabled: true };
  const custom = { name: "Reviewer", permissions: ["invoice.approve"] };
  const southRoles = () => role(b, "read", undefined, undefined, "operator", south);
  const northBefore = await role(a, "read");
  const southBefore = await southRoles();
  assert.equal(northBefore.revision, 1);
  assert.deepEqual(southBefore, northBefore);
  assert.equal(Object.hasOwn(northBefore.switches, "viewer"), profile.mayAdjust);
  assert.equal(northBefore.allowedCustomPermissions.includes("invoice.approve"), profile.mayCreate);
  assert.equal(
    (
      await a.call("add", {
        actor: "operator",
        workspace: south,
        target: target.subject,
        roles: ["viewer"],
        key: randomUUID(),
      })
    ).status,
    "confirmed",
  );
  await can("reader", approve, false);
  await can("reader", approve, false, { context: south });
  await role(a, "set", op(1, { ...edit, permission: "invoice.delete" }), "invalid_argument");
  await role(
    b,
    "create",
    op(1, { ...custom, permissions: ["members.manage"] }),
    "invalid_argument",
  );
  if (profile.mayAdjust) await role(b, "set", op(1, edit), "forbidden", "reader");
  if (profile.mayCreate) await role(a, "create", op(1, custom), "forbidden", "reader");

  const beforeWrites = lab.graph.writes.length;
  const proposals = [op(1, edit), op(1, edit)];
  const edits = await Promise.all(
    [a, b].map((worker, index) =>
      role(
        worker,
        "set",
        proposals[index],
        profile.mayAdjust ? [undefined, "conflict", "unavailable"] : ["invalid_argument"],
      ),
    ),
  );
  const receiptIds = [];
  let revision = 1;
  let editOperation = proposals[0].idempotencyKey;
  if (profile.mayAdjust) {
    assert.equal(edits.filter(({ status }) => status === "confirmed").length, 1);
    assert.equal(edits.filter(({ refused }) => refused).length, 1);
    editOperation = edits.find(({ status }) => status === "confirmed").operationId;
    receiptIds.push(
      ...(await operationReceipts(lab, workspace, editOperation, ["role_policy.set.confirmed"])),
    );
    await role(b, "set", op(1, { ...edit, enabled: false }), "conflict");
    revision++;
    assert.equal(lab.graph.writes.length, beforeWrites + 1);
  } else {
    assert.deepEqual(edits, Array(2).fill({ refused: "invalid_argument" }));
    assert.equal(lab.graph.writes.length, beforeWrites);
  }
  assert.equal((await role(a, "read")).revision, revision);
  assert.deepEqual(await southRoles(), southBefore);
  await can("reader", approve, profile.mayAdjust);
  await can("reader", approve, false, { context: south });
  observe("P3", "concurrent-role-revisions", editOperation, "enforced", [
    "stale-or-disabled-edit-refused",
    "no-other-tenant-mutation",
  ]);

  const input = op(revision, custom);
  let availableOperation = profile.mayAdjust ? editOperation : roleInitializations[0];
  if (profile.mayCreate) {
    const created = await role(b, "create", input);
    assert.equal(created.status, "confirmed");
    assert.equal(created.revision, ++revision);
    availableOperation = created.operationId;
    assert.deepEqual(await role(a, "create", input), created);
    receiptIds.push(
      ...(await operationReceipts(lab, workspace, created.operationId, [
        "role_policy.create.confirmed",
      ])),
    );
    const assignment = { roleId: created.roleId, target };
    await role(b, "assign", op(1, assignment), "not_found", "operator", south);
    assert.equal((await role(a, "assign", op(revision, assignment))).status, "confirmed");
    await can("reader", approve, true);
  } else {
    await role(b, "create", input, "invalid_argument");
    assert.equal((await role(a, "read")).roles.length, 0);
  }
  assert.deepEqual(await southRoles(), southBefore);
  await can("reader", approve, false, { context: south });
  if (!receiptIds.length)
    receiptIds.push(
      ...(await operationReceipts(lab, workspace, roleInitializations[0], [
        "role_policy.initialize.confirmed",
      ])),
    );
  observe(
    "P3",
    "independent-role-controls",
    availableOperation,
    "enforced",
    ["product-bounds", "tenant-isolation", "durable-receipt"],
    receiptIds,
  );
}

export async function roleProfiles(lab, results) {
  const compiler = lab.open("go");
  try {
    for (const profile of profiles) {
      const manifest = structuredClone(lab.options.manifest);
      const controls = manifest.workspaceRoleControls;
      controls.editPredefined = profile.edit;
      if (!profile.custom) controls.customRoles = { enabled: false };
      await withPolicyProfile(lab, compiler, manifest, "roles-" + profile.name, async (peer) => {
        const configured = policyOptions(peer);
        for (const pair of matrix)
          await pairLab(
            peer,
            pair,
            async (base) => roleControls(await setup(base), results, profile),
            configured,
          );
      });
    }
  } finally {
    await compiler.close();
  }
}
