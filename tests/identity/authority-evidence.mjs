import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const writerRole = (lab) => {
  const role = new URL(lab.db.writerURL).username;
  assert.match(role, /^[a-z0-9_]+$/);
  return role;
};

export async function prepareAuthorityEvidence(lab) {
  const role = writerRole(lab);
  await lab.sql.query(`
    CREATE SCHEMA authority_fixture;
    CREATE TABLE authority_fixture.effects(
      operation_id text PRIMARY KEY, workspace_id text NOT NULL, subject text NOT NULL,
      permission text NOT NULL, target text NOT NULL, ingress text NOT NULL);
    GRANT USAGE ON SCHEMA authority_fixture TO ${role};
    GRANT INSERT ON authority_fixture.effects TO ${role};`);
}

export function observeAuthority(ctx, results) {
  const { a, b, lab, host, workspace } = ctx;
  const { productId, environment } = lab.options.config;
  const deployment = [productId, environment, workspace];
  function record(scenario, name, result) {
    const {
      profile = "agent",
      lane = [a, b],
      target = "issuer",
      operationId,
      outcome,
      observations,
      receiptIds,
    } = result;
    const observe = results.observer(
      lab.options.config,
      scenario,
      lane.map((p) => p.language),
      target,
      profile,
    );
    observe(name, {
      workspace,
      processes: lane.map((p) => p.pid),
      operationId,
      outcome,
      observations,
      receiptIds,
    });
  }
  async function dispatch(
    who,
    target,
    { p = b, ingress = "api", expected, operationId = randomUUID() } = {},
  ) {
    assert(["api", "tool"].includes(ingress));
    const actor = await p.call(
      "task." + ingress,
      {
        ...(ingress === "tool" ? { input: { execution: who.execution } } : who),
        workspace,
        key: operationId,
        permission: target.permission,
        target: target.resourceId,
      },
      expected,
      { reuse: true },
    );
    const { rows } = await lab.sql.query(
      "SELECT workspace_id,subject,permission,target,ingress FROM authority_fixture.effects WHERE operation_id=$1",
      [operationId],
    );
    assert.deepEqual(
      rows,
      expected
        ? []
        : [
            {
              workspace_id: workspace,
              subject: actor.subject,
              permission: target.permission,
              target: target.resourceId ?? "",
              ingress,
            },
          ],
    );
    if (!expected) {
      assert.equal(actor.issuer, lab.stack.issuer);
      if (who.execution) assert.equal(actor.workspace, workspace);
    }
    return { actor, operationId };
  }
  async function state(kind, id) {
    const { rows } = await lab.sql.query(
      `SELECT body FROM heimdall_delegation.records
       WHERE product_id=$1 AND environment=$2 AND workspace_id=$3 AND kind=$4 AND id=$5`,
      [...deployment, kind, id],
    );
    return rows[0]?.body;
  }
  async function noGrant(input) {
    assert.equal(await state("grant", input.grantId), undefined);
    const { rowCount } = await lab.sql.query(
      `SELECT 1 FROM heimdall_delegation.operation_receipts
       WHERE product_id=$1 AND environment=$2 AND workspace_id=$3 AND operation_id=$4`,
      [...deployment, input.operationId],
    );
    assert.equal(rowCount, 0);
  }
  async function events() {
    const { rows } = await lab.sql.query(
      `SELECT e.event,d.event_id AS queued FROM heimdall.audit_events e
       LEFT JOIN heimdall.audit_deliveries d USING (product_id,environment,event_id)
       WHERE e.product_id=$1 AND e.environment=$2 AND (d.sink_id='siem' OR d.sink_id IS NULL)`,
      [productId, environment],
    );
    return rows
      .map(({ event, queued }) => ({
        queued,
        body: JSON.parse(Buffer.from(event.payload, "base64url").toString()),
      }))
      .filter(({ body }) => body.tenantId === workspace);
  }
  async function auditSnapshot() {
    return new Set((await events()).map(({ body }) => body.eventId));
  }
  async function allowedSince(before, execution, action, expected) {
    const assignment = host.proofs[execution.workloadEvidence];
    const durable = await state("execution", assignment.executionId);
    assert.equal(durable.id, assignment.executionId);
    assert.equal(durable.evidence.mode, expected.mode);
    assert.equal(durable.executor.actor.subject, expected.subject);
    assert.equal(durable.authority.subject, expected.authority);
    const entries = (await events()).filter(({ body }) => !before.has(body.eventId));
    const completions = entries.filter(
      ({ body }) =>
        body.eventType === "heimdall.authorization.completed" &&
        body.outcome === "allow" &&
        body.action === action &&
        body.actor.execution?.executionDigest === durable.evidence.proofDigest,
    );
    assert.equal(completions.length, 1);
    const [complete] = completions;
    const requests = entries.filter(
      ({ body }) =>
        body.eventType === "heimdall.authorization.requested" &&
        body.decisionId === complete.body.decisionId,
    );
    assert.equal(requests.length, 1);
    const [request] = requests;
    const e = complete.body;
    const x = e.actor.execution;
    assert.equal(complete.queued, e.eventId);
    assert.equal(request.queued, request.body.eventId);
    assert.equal(request.body.action, action);
    assert.equal(request.body.requestId, e.requestId);
    assert.deepEqual(request.body.actor, e.actor);
    assert.equal(e.actor.subject, expected.subject);
    assert.equal(x.authority.subject, expected.authority);
    assert.equal(x.initiator?.subject, expected.initiator);
    assert.equal(x.mode, expected.mode);
    assert.equal(x.clientId, assignment.clientId);
    assert.equal(x.workspaceId, workspace);
    assert.equal(x.lineage.length, expected.lineage ?? 0);
    assert.match(x.workloadDigest, /^[a-f0-9]{64}$/);
    if (expected.initiator) assert.match(x.instructionDigest, /^[a-f0-9]{64}$/);
    return { receiptIds: [request.body.eventId, e.eventId], execution: x };
  }
  async function withProof(execution, replacement, fn) {
    const key = execution.workloadEvidence;
    const previous = host.proofs[key];
    host.proofs[key] = { ...previous, ...replacement };
    try {
      return await fn();
    } finally {
      host.proofs[key] = previous;
    }
  }
  async function withOutage(table, fn) {
    assert(["heimdall_bindings.barriers", "heimdall_delegation.records"].includes(table));
    const role = writerRole(lab);
    await lab.sql.query("REVOKE SELECT ON " + table + " FROM " + role);
    try {
      return await fn();
    } finally {
      await lab.sql.query("GRANT SELECT ON " + table + " TO " + role);
    }
  }
  async function credentialState({ credentialId }) {
    const { rows } = await lab.sql.query(
      `SELECT c.credential_id,c.agent_subject,c.provider_subject,c.workload_id,c.spiffe_id,
              c.cleanup,s.client_id,s.key_id,s.retired
       FROM heimdall_agents.credentials c JOIN heimdall_bindings.slots s
         ON (c.scope,c.credential_id)=(s.scope,s.slot_id)
       WHERE c.credential_id=$1`,
      [credentialId],
    );
    assert.equal(rows.length, 1);
    return rows[0];
  }
  return {
    record,
    dispatch,
    state,
    noGrant,
    auditSnapshot,
    allowedSince,
    withProof,
    withOutage,
    credentialState,
  };
}
