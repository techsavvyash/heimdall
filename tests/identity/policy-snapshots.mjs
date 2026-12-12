import assert from "node:assert/strict";
import { captureDecision, policyObserver } from "./policy-evidence.mjs";

function perItem({ decision, events }, expected) {
  assert.equal(decision.outcome, "allow");
  const children = events.filter((event) => event.parentDecisionId === decision.decisionId);
  const finished = children.filter(
    (event) => event.eventType === "heimdall.authorization.completed",
  );
  assert.deepEqual(
    finished.map(({ action, outcome }) => [action, outcome]).sort(),
    expected.map(({ permission, allowed }) => [permission, allowed ? "allow" : "deny"]).sort(),
  );
  for (const item of finished) {
    const request = children.find(
      (event) =>
        event.eventType === "heimdall.authorization.requested" &&
        event.action === item.action &&
        event.decisionId === item.decisionId,
    );
    assert.equal(request?.requestId, item.requestId);
  }
  return finished.map(({ eventId }) => eventId);
}

export async function snapshots({ lab, a, b, scoped, workspace, observe, results }) {
  const actions = lab.options.manifest.permissions.toReversed();
  assert.equal(actions.length, 40);
  const { batches, faults } = lab.graph;
  const single = (p) => policyObserver(results, lab, [p], workspace, "contract");
  const sameSDK = a.language === b.language;
  for (const actor of ["operator", "reader"]) {
    const start = batches.length;
    const reverse = faults.length;
    lab.graph.inject("batch-reverse");
    const snapshot = await captureDecision(lab, workspace, "permissions.check", () =>
      scoped(a, "batch", actions, undefined, actor),
    );
    const { decisions } = snapshot.result;
    assert.equal(faults.length, reverse + 1);
    assert.deepEqual(faults[reverse].sent, faults[reverse].requested.toReversed());
    assert.deepEqual(batches.slice(start), [7, 7, 7, 7, 7, 5]);
    const expected = [];
    for (const permission of actions) {
      const { allowed } = await b.call("can", { actor, workspace, permission });
      expected.push({ permission, allowed });
    }
    assert.deepEqual(decisions, expected);
    const receiptIds = perItem(snapshot, expected);
    assert.deepEqual(
      (await scoped(b, "permissions", undefined, undefined, actor)).permissions,
      expected
        .filter((x) => x.allowed)
        .map((x) => x.permission)
        .sort(),
    );
    if (actor === "reader") {
      assert(expected.some(({ allowed }) => allowed) && expected.some(({ allowed }) => !allowed));
      const { decisionId } = snapshot.decision;
      observe(
        "P1",
        "batch-versus-individual",
        decisionId,
        "parity",
        ["forty-actions", "equivalent-individual-decisions", "per-item-audit"],
        receiptIds,
      );
      observe(
        "P1",
        "forced-batch-split",
        decisionId,
        "parity",
        ["equivalent-individual-decisions", "bounded-dependencies", "per-item-audit"],
        receiptIds,
      );
      if (sameSDK)
        single(a)("P1", "reordered-batch-results", decisionId, "parity", [
          "items-correlated-by-id",
        ]);
    }
  }
  for (const mode of ["batch-invalid", "batch-incomplete", "batch-duplicate", "batch-unexpected"]) {
    const count = faults.length;
    lab.graph.inject(mode);
    const { result, decision } = await captureDecision(lab, workspace, "permissions.check", () =>
      scoped(b, "batch", actions, "unavailable"),
    );
    assert.equal(result, undefined);
    assert.equal(decision.outcome, "unavailable");
    assert.equal(faults.length, count + 1);
    assert.equal(faults[count].kind, mode);
    if (sameSDK && (mode === "batch-incomplete" || mode === "batch-unexpected"))
      single(b)(
        "P1",
        mode === "batch-incomplete" ? "incomplete-batch-results" : "malformed-batch-results",
        decision.decisionId,
        decision.outcome,
        ["no-partial-snapshot"],
      );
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
