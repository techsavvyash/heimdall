import assert from "node:assert/strict";

function scope(lab, workspace) {
  const { productId, environment } = lab.options.config;
  return [productId, environment, workspace];
}

export async function workspaceState(lab, workspace) {
  const { rows } = await lab.sql.query(
    `SELECT w.name,w.lifecycle,w.mutation_blocked AS blocked,
       (SELECT count(*)::int FROM heimdall_managed.membership_candidates c
        WHERE (c.product_id,c.environment,c.workspace_id)=(w.product_id,w.environment,w.workspace_id)) AS candidates
     FROM heimdall_managed.workspaces w WHERE (w.product_id,w.environment,w.workspace_id)=($1,$2,$3)`,
    scope(lab, workspace),
  );
  assert.equal(rows.length, 1, "Expected one managed workspace");
  return rows[0];
}

export async function journal(lab, workspace, kind) {
  const { rows } = await lab.sql.query(
    `SELECT operation_id AS "operationId",state,generation::int,dispatch_count::int AS dispatches,
       convert_from(intent_payload,'UTF8')::jsonb AS intent,store_id,model_id
     FROM heimdall_managed.operations
     WHERE (product_id,environment,workspace_id)=($1,$2,$3) AND kind=$4`,
    [...scope(lab, workspace), kind],
  );
  for (const row of rows) {
    assert.equal(row.store_id, lab.graph.openfga.storeId);
    assert.equal(row.model_id, lab.graph.openfga.modelId);
  }
  return rows;
}

export async function audit(lab, workspace) {
  const { rows } = await lab.sql.query(
    `SELECT e.event,d.state AS delivery FROM heimdall_retention.event_identities i
     JOIN heimdall.audit_events e USING(product_id,environment,event_id)
     LEFT JOIN heimdall.audit_deliveries d USING(product_id,environment,event_id)
     WHERE (i.product_id,i.environment,i.tenant_id)=($1,$2,$3) AND (d.sink_id='siem' OR d.sink_id IS NULL)`,
    scope(lab, workspace),
  );
  return rows.map(({ event, delivery }) => {
    const body = JSON.parse(Buffer.from(event.payload, "base64url").toString("utf8"));
    assert.equal(body.eventId, event.eventId);
    assert.equal(body.productId, lab.options.config.productId);
    assert.equal(body.environment, lab.options.config.environment);
    assert.equal(body.tenantId, workspace);
    assert.equal(delivery, "pending", "Missing durable SIEM delivery");
    return body;
  });
}

export async function receipt(
  lab,
  { workspaceId, operationId },
  kind,
  intent,
  outcome,
  evidenceId,
) {
  const family =
    kind === "retire_workspace"
      ? "workspace.retirement"
      : ["grant_owner", "transfer_owner", "revoke_owner"].includes(kind)
        ? "ownership"
        : "membership";
  const expected = [
    [intent, "requested", `heimdall.${family}.intent`],
    [`${kind}.dispatch`, "attempted", `heimdall.${family}.attempt`],
  ];
  if (outcome !== "confirmed")
    expected.push([`${kind}.uncertain`, "outcome_unknown", `heimdall.${family}.completed`]);
  if (outcome === "recovered")
    expected.push([`${kind}.recover`, "succeeded", "heimdall.recovery.completed"]);
  if (outcome !== "uncertain")
    for (const stage of ["confirm", "complete"])
      expected.push([`${kind}.${stage}`, "succeeded", `heimdall.${family}.completed`]);
  const events = (await audit(lab, workspaceId)).filter(
    (event) => event.operationId === operationId,
  );
  assert.deepEqual(
    events.map(({ action, outcome, eventType }) => [action, outcome, eventType]).sort(),
    expected.sort(),
    "Unexpected durable lifecycle audit sequence",
  );
  assert.equal(new Set(events.map(({ eventId }) => eventId)).size, events.length);
  for (const event of events) {
    assert.equal(event.modelId, lab.graph.openfga.modelId);
    assert.equal(event.manifestVersion, lab.options.config.manifestVersion);
    assert.deepEqual(event.target, { type: "workspace", id: workspaceId });
    const stage = event.action.split(".").at(-1);
    if (evidenceId && ["recover", "confirm", "complete"].includes(stage)) {
      assert.equal(event.requestId, evidenceId);
      assert.deepEqual(event.actor, { kind: "system", id: "lifecycle-maintenance" });
    } else {
      assert.equal(event.actor.kind, "user");
      assert.equal(event.actor.issuer, lab.options.config.issuer);
    }
  }
}

export async function workspaceTuples(lab, workspace) {
  const { graph } = lab;
  const object = "workspace:" + workspace;
  const tuples = [];
  const cursors = new Set();
  let cursor;
  do {
    const response = await fetch(`${graph.directUrl}/stores/${graph.openfga.storeId}/read`, {
      method: "POST",
      headers: { authorization: "Bearer " + graph.key, "content-type": "application/json" },
      body: JSON.stringify({
        tuple_key: { object },
        consistency: "HIGHER_CONSISTENCY",
        continuation_token: cursor,
        page_size: 100,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    assert(response.ok, "Managed workspace graph readback failed");
    const body = await response.json();
    for (const { key } of body.tuples ?? []) {
      assert.equal(key.object, object);
      tuples.push(key);
    }
    cursor = body.continuation_token;
    assert(!cursor || !cursors.has(cursor), "Duplicate graph readback cursor");
    cursors.add(cursor);
  } while (cursor);
  return tuples;
}

export function principal(lab, subject) {
  return (
    "user:" +
    Buffer.from(JSON.stringify([lab.options.config.issuer, subject])).toString("base64url")
  );
}

export async function owners(lab, workspace) {
  const relation = lab.graph.expected.roles[lab.options.manifest.ownerRole].assignment;
  const tuples = await workspaceTuples(lab, workspace);
  const owners = tuples.filter((key) => key.relation === relation).map((key) => key.user);
  for (const user of owners)
    assert(tuples.some((key) => key.user === user && key.relation === "member"));
  return owners.sort();
}
