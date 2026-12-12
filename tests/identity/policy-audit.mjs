import assert from "node:assert/strict";

// Observe durable receipts via the independent database administrator. No SDK
// return value can establish that the decision and its delivery were persisted.
export async function policyAudit({ sql, users, options, raw }, secrets, pairs) {
  const { rows } = await sql.query(`SELECT e.event,d.event_id AS queued FROM heimdall.audit_events e
 LEFT JOIN heimdall.audit_deliveries d ON (e.product_id,e.environment,e.event_id)=(d.product_id,d.environment,d.event_id)
 AND d.sink_id='siem'`);
  for (const s of [
    raw,
    options.adminToken,
    options.loginToken,
    options.clientSecret,
    ...Object.values(users).map((u) => u.password),
  ]) {
    assert(s);
    secrets.add(s);
  }
  const leak = (value) =>
    value && typeof value === "object" ? Object.values(value).some(leak) : secrets.has(value);
  const requests = new Map(),
    completed = new Map(),
    actions = new Set(),
    children = new Map();
  let policyWrites = 0;
  for (const { event, queued } of rows) {
    const body = Buffer.from(event.payload, "base64url").toString();
    const e = JSON.parse(body);
    assert(queued === e.eventId, "Missing SIEM outbox entry");
    assert(
      e.productId === options.config.productId && e.environment === options.config.environment,
    );
    assert(
      !leak(e) && !body.includes("PRIVATE KEY") && !body.includes("resource.amount"),
      "Unexpected credential or raw fact in receipt",
    );
    if (e.eventType === "heimdall.policy.completed") {
      assert.equal(e.modelId, options.config.openfga.modelId);
      assert(e.tenantId && e.actor.clientId && e.policyVersion);
      assert.match(e.target.id, /^[a-f0-9]{64}$/);
      actions.add(e.action + "." + e.outcome);
      policyWrites++;
    }
    if (e.eventType === "heimdall.authorization.requested") {
      assert(!requests.has(e.decisionId));
      requests.set(e.decisionId, e);
    }
    if (e.eventType !== "heimdall.authorization.completed") continue;
    assert(!completed.has(e.decisionId));
    completed.set(e.decisionId, e);
    actions.add(e.action + "." + e.outcome);
    if (e.parentDecisionId) {
      if (!children.has(e.parentDecisionId)) children.set(e.parentDecisionId, []);
      children.get(e.parentDecisionId).push(e);
    }
  }
  assert.equal(requests.size, completed.size);
  let completeBatches = 0,
    incompleteBatches = 0;
  for (const [id, request] of requests) {
    const result = completed.get(id);
    assert(
      result &&
        request.action === result.action &&
        request.requestId === result.requestId &&
        request.tenantId === result.tenantId,
    );
    if (result.parentDecisionId) assert(requests.has(result.parentDecisionId));
    if (!["permissions.check", "permissions.list"].includes(request.action)) continue;
    const items = children.get(id) ?? [];
    if (items.length !== 40) continue;
    assert.equal(new Set(items.map((item) => item.action)).size, 40);
    if (result.outcome === "allow") {
      assert(
        items.every(
          (item) =>
            ["allow", "deny"].includes(item.outcome) &&
            item.actor.clientId &&
            item.tenantId === request.tenantId,
        ),
      );
      const revisions = new Set(items.map((item) => item.attributes.workspaceRevision));
      assert.equal(revisions.size, 1);
      assert.match([...revisions][0], /^[1-9][0-9]*$/);
      completeBatches++;
    } else {
      assert.equal(result.outcome, "unavailable");
      assert(items.some((item) => item.outcome === "unavailable"));
      incompleteBatches++;
    }
  }
  assert(completeBatches >= 4 * pairs && incompleteBatches >= 2 * pairs);
  for (const action of [
    "guard.attempt.allow",
    "guard.attempt.deny",
    "guard.dispatch.allow",
    "role_policy.set.confirmed.succeeded",
    "resource.grant.recovery.succeeded",
    "resource.retire.completion.succeeded",
    "membership.remove_member.allow",
    "invoice.review.allow",
    "invoice.review.deny",
    "expense.approve.allow",
    "expense.approve.deny",
  ])
    assert(actions.has(action), "Missing audit decision " + action);
  return {
    events: rows.length,
    decisions: completed.size,
    policyWrites,
    completeBatches,
    incompleteBatches,
  };
}
