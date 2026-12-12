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
  for (const mode of ["batch-invalid", "batch-incomplete"]) {
    lab.graph.inject(mode);
    await scoped(b, "batch", actions, "unavailable");
  }
  await scoped(a, "batch", [actions[0], actions[0]], "invalid_argument");
  await scoped(a, "batch", ["unregistered.read"], "invalid_argument");
  assert.deepEqual((await scoped(b, "batch", [])).decisions, []);
}
