import assert from "node:assert/strict";
export async function snapshots({ lab, a, b, scoped, workspace }) {
  const actions = lab.options.manifest.permissions.toReversed();
  assert.equal(actions.length, 40);
  const { batches } = lab.graph;
  for (const actor of ["operator", "reader"]) {
    const start = batches.length;
    lab.graph.inject("batch-reverse");
    const { decisions } = await scoped(a, "batch", actions, undefined, actor);
    assert.deepEqual(batches.slice(start), [7, 7, 7, 7, 7, 5]);
    const expected = [];
    for (const permission of actions) {
      const { allowed } = await b.call("can", { actor, workspace, permission });
      expected.push({ permission, allowed });
    }
    assert.deepEqual(decisions, expected);
    assert.deepEqual(
      (await scoped(b, "permissions", undefined, undefined, actor)).permissions,
      expected
        .filter((x) => x.allowed)
        .map((x) => x.permission)
        .sort(),
    );
  }
  for (const mode of ["batch-invalid", "batch-incomplete", "batch-duplicate", "batch-unexpected"]) {
    lab.graph.inject(mode);
    await scoped(b, "batch", actions, "unavailable");
  }
  // A 40-item group also needs capacity for its parent. Leave room for
  // only 40 outstanding decisions. The atomic group must fail before any
  // provider request, with no outstanding child or reservation left behind.
  const {
    rows: [budget],
  } = await lab.sql.query(
    "SELECT byte_limit, used_bytes, reserved_bytes FROM heimdall_capacity.policy WHERE singleton",
  );
  const setLimit = (bytes) =>
    lab.sql.query(
      `WITH changed AS (
      UPDATE heimdall_capacity.policy SET byte_limit=$1 WHERE singleton RETURNING byte_limit
    ) UPDATE heimdall_capacity.upgrade SET byte_limit=(SELECT byte_limit FROM changed)`,
      [bytes],
    );
  const before = batches.length;
  try {
    await setLimit(
      Number(budget.used_bytes) + Number(budget.reserved_bytes) + 3_000_000 * actions.length,
    );
    await scoped(a, "batch", actions, "audit_unavailable");
    assert.equal(batches.length, before);
    const {
      rows: [after],
    } = await lab.sql.query("SELECT reserved_bytes FROM heimdall_capacity.policy WHERE singleton");
    assert.equal(after.reserved_bytes, budget.reserved_bytes);
  } finally {
    await setLimit(budget.byte_limit);
  }
  await scoped(a, "batch", [actions[0], actions[0]], "invalid_argument");
  await scoped(a, "batch", ["unregistered.read"], "invalid_argument");
  assert.deepEqual((await scoped(b, "batch", [])).decisions, []);
}
