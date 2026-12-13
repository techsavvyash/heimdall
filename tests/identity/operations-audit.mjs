import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { withConnector } from "./policy-outbound.mjs";
import { product } from "./policy-resources.mjs";
import { decode } from "./operations-siem.mjs";

// A failed local append happens inside PostgreSQL, even if the caller and
// downstream services would otherwise approve the operation.
async function withWriteFailure(sql, run) {
  await sql.query(`CREATE FUNCTION public.reject_receipt() RETURNS trigger
    LANGUAGE plpgsql AS $$
    DECLARE encoded text := translate(NEW.event->>'payload','-_','+/');
            body jsonb := convert_from(decode(encoded || repeat('=',(4-length(encoded)%4)%4),'base64'),'utf8')::jsonb;
    BEGIN
      IF (body->>'eventType'='heimdall.authorization.requested' AND body->>'parentDecisionId' IS NULL AND body->>'action' IN
        ('invoice.approve','membership.assign_roles'))
      OR (body->>'action'='guard.dispatch' AND body->>'eventType'='heimdall.authorization.requested')
      THEN RAISE EXCEPTION 'injected receipt outage'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER reject_receipt BEFORE INSERT ON heimdall.audit_events
    FOR EACH ROW EXECUTE FUNCTION public.reject_receipt()`);
  try {
    await run();
  } finally {
    await sql.query(
      "DROP TRIGGER reject_receipt ON heimdall.audit_events; DROP FUNCTION public.reject_receipt()",
    );
  }
}

export async function auditDecisions(ctx, observe) {
  const { lab, a, b, workspace, scoped } = ctx;
  const { sql } = lab;
  const viewer = "reader";
  const actor = "operator";
  const target = randomUUID();
  const permissions = ["invoice.read", "invoice.approve"];
  const batch = async (worker, allowed) => {
    const { decisions } = await scoped(worker, "batch", permissions, undefined, viewer);
    assert.deepEqual(decisions, [
      { permission: permissions[0], allowed: true },
      { permission: permissions[1], allowed },
    ]);
  };
  await sql.query(
    "INSERT INTO ledger.invoices(workspace_id,invoice_id,total_cents) VALUES ($1,$2,510)",
    [workspace, target],
  );
  const save = (p, actor, expected) =>
    p.call("product.save", { workspace, actor, target, key: randomUUID() }, expected);
  const change = (p, expected) =>
    p.call(
      "assignRoles",
      {
        workspace,
        actor,
        target: lab.users.reader.id,
        key: randomUUID(),
        roles: ["approver"],
      },
      expected,
    );
  const check = async (n) => {
    const { rows } = await sql.query(
      `SELECT version,
      (SELECT count(*)::int FROM ledger.jobs WHERE workspace_id=$1 AND invoice_id=$2) AS jobs
      FROM ledger.invoices WHERE workspace_id=$1 AND invoice_id=$2`,
      [workspace, target],
    );
    assert.deepEqual(rows, [{ version: n + 1, jobs: n }]);
  };
  await batch(a, false);
  await save(b, viewer, "forbidden");
  const invoice = product(ctx, "invoice");
  assert.equal((await invoice.mutation(a, "initialize")).status, "confirmed");
  return withConnector(ctx, async (dispatch) => {
    const writes = lab.graph.writes.length;
    await withWriteFailure(sql, async () => {
      for (const worker of [a, b]) {
        await save(worker, actor, "audit_unavailable");
        await change(worker, "audit_unavailable");
        await dispatch(worker, actor, invoice.resource, "audit_unavailable");
      }
      await check(0);
      assert.equal(lab.graph.writes.length, writes);
    });
    await batch(b, false);
    const result = await change(b);
    assert.equal(result.status, "confirmed");
    assert(lab.graph.writes.length > writes);
    await batch(a, true);
    const { receipt } = await save(a, viewer);
    assert(receipt);
    await check(1);
    await dispatch(b, actor, invoice.resource);
    const processes = [a.pid, b.pid];
    observe("local-audit-write-failure", {
      workspace,
      processes,
      operationId: target,
      outcome: "audit-unavailable",
      observations: { "no-protected-write": true, "no-dispatch": true },
    });
    return { workspace, processes, operationId: result.operationId };
  });
}

export async function receipts(lab, secrets) {
  const { sql, raw, options, users } = lab;
  for (const secret of [
    raw,
    options.adminToken,
    options.loginToken,
    options.clientSecret,
    options.openfgaKey,
    options.key,
    ...Object.values(users).map((u) => u.password),
  ]) {
    assert(secret);
    secrets.add(secret);
  }
  const { rows } =
    await sql.query(`SELECT e.event,e.product_id,e.environment,d.event_id AS queued FROM heimdall.audit_events e
    LEFT JOIN heimdall.audit_deliveries d USING(product_id, environment, event_id)`);
  const events = [];
  const requested = new Map();
  const completed = new Map();
  for (const row of rows) {
    const e = decode(row);
    const payload = JSON.stringify(e);
    for (const secret of secrets) assert(!payload.includes(secret), "Credential in audit receipt");
    assert(!payload.includes("PRIVATE KEY"));
    assert(
      e.eventId === row.queued &&
        e.productId === row.product_id &&
        e.environment === row.environment &&
        options.config.productId === e.productId &&
        options.config.environment === e.environment,
    );
    events.push(e);
    for (const [type, entries] of [
      ["requested", requested],
      ["completed", completed],
    ]) {
      if (e.eventType === "heimdall.authorization." + type) {
        assert(e.decisionId && !entries.has(e.decisionId));
        entries.set(e.decisionId, e);
      }
    }
  }
  assert.equal(requested.size, completed.size);
  for (const [id, e] of completed) {
    const request = requested.get(id);
    assert(
      request &&
        request.productId === e.productId &&
        request.environment === e.environment &&
        request.requestId === e.requestId &&
        request.action === e.action &&
        request.tenantId === e.tenantId,
    );
    if (e.parentDecisionId) assert(completed.has(e.parentDecisionId));
  }
  return { events, decisions: completed.size };
}

export function verifyReceipts(events, entry, transfer, observe) {
  const { workspace, processes, operationId } = entry;
  const local = events.filter((e) => e.tenantId === workspace);
  const completed = local.filter((e) => e.eventType === "heimdall.authorization.completed");
  for (const outcome of ["allow", "deny"]) {
    assert(
      completed.some(
        (e) => e.action === "invoice.approve" && !e.parentDecisionId && e.outcome === outcome,
      ),
    );
  }
  const batches = completed.filter((e) => e.action === "permissions.check");
  assert.equal(batches.length, 3);
  for (const batch of batches) {
    const siblings = completed.filter((e) => e.parentDecisionId === batch.decisionId);
    assert.deepEqual(siblings.map((e) => e.action).sort(), ["invoice.approve", "invoice.read"]);
    assert.equal(batch.outcome, "allow");
    assert(siblings.every((e) => e.outcome === "allow" || e.outcome === "deny"));
  }
  const role = local.filter((e) => e.operationId === operationId);
  const ownership = events.filter(
    (e) => e.tenantId === transfer.workspace && e.operationId === transfer.operationId,
  );
  for (const [family, set] of [
    ["membership", role],
    ["ownership", ownership],
  ]) {
    for (const [stage, outcome] of [
      ["intent", "requested"],
      ["attempt", "attempted"],
      ["completed", "succeeded"],
    ])
      assert(
        set.some(
          (e) => e.eventType === "heimdall." + family + "." + stage && e.outcome === outcome,
        ),
        "Missing " + family + " " + stage,
      );
  }
  assert(role.some((e) => e.action === "assign_roles.confirm"));
  const uncertain = ownership.find((e) => e.outcome === "outcome_unknown");
  const recovered = ownership.find(
    (e) => e.eventType === "heimdall.recovery.completed" && e.outcome === "succeeded",
  );
  assert(uncertain && recovered && uncertain.recordedAt <= recovered.recordedAt);
  observe("post-dispatch-ambiguity", {
    ...transfer,
    outcome: "outcome-unknown",
    observations: { "durable-recovery-reference": true },
    receiptIds: [uncertain.eventId, recovered.eventId],
  });
  observe("durable-required-event-types", {
    workspace,
    processes,
    operationId,
    outcome: "committed",
    observations: {
      allow: true,
      deny: true,
      "batch-items": true,
      "role-change": true,
      transfer: true,
      recovery: true,
    },
    receiptIds: [role[0].eventId, recovered.eventId, ...batches.map((e) => e.eventId)],
  });
}
