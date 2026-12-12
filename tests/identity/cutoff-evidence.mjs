import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { decisionCheckpoint } from "./evidence.mjs";
import { arrivalBefore, withGate } from "./gate.mjs";
import { clients, login, passwordFlow } from "./lab.mjs";

function management(lab, admin) {
  const { sql } = lab;
  const actor = "cutoff-manager";
  const authenticate = (worker, credential, name = "cutoff-subject", expected) =>
    worker.call("authenticate", { actor: name, credential }, expected);
  const command = (op, target) => ({ op, target, actor, key: randomUUID() });
  const invoke = async (worker, { op, ...params }, expected, credential = admin) => {
    await authenticate(worker, credential, actor);
    return worker.call(op, params, expected);
  };
  const generation = async () =>
    (await sql.query("SELECT epoch FROM heimdall_bindings.epochs ORDER BY scope")).rows;
  const receipt = async ({ key }) =>
    (
      await sql.query(
        "SELECT operation_id,revision,target_type FROM heimdall_bindings.receipts WHERE operation_id=$1",
        [key],
      )
    ).rows;
  const confirmed = async (request, acknowledgement, targetType) => {
    assert(acknowledgement.status === "confirmed" && !acknowledgement.replayed);
    assert.equal(acknowledgement.operationId, request.key);
    assert(acknowledgement.revision > 0);
    const stored = await receipt(request);
    assert.deepEqual(stored, [
      {
        operation_id: request.key,
        target_type: targetType,
        revision: String(acknowledgement.revision),
      },
    ]);
    return [stored[0].operation_id];
  };
  return { authenticate, command, invoke, generation, receipt, confirmed };
}

async function families(lab) {
  const result = await lab.sql.query(
    "SELECT family_id FROM heimdall_bindings.families ORDER BY family_id",
  );
  return result.rows.map((row) => row.family_id);
}

async function rotationState(lab, session) {
  const result = await lab.sql.query(
    `SELECT revision,access_until,
        (SELECT count(*)::int FROM heimdall_bindings.session_events
          WHERE target=$1 AND event_type='refresh') AS completed
      FROM heimdall_bindings.families WHERE family_id=$1`,
    [session.sessionId],
  );
  assert.equal(result.rowCount, 1);
  return result.rows[0];
}

async function withReceiptOutage(sql, run) {
  await sql.query(`CREATE FUNCTION no_cutoff_receipt() RETURNS trigger LANGUAGE plpgsql AS
    'BEGIN RAISE EXCEPTION ''receipt unavailable''; END';
    CREATE TRIGGER no_cutoff_receipt BEFORE INSERT ON heimdall_bindings.receipts
    FOR EACH ROW EXECUTE FUNCTION no_cutoff_receipt()`);
  try {
    await run();
  } finally {
    await sql.query(
      "DROP TRIGGER no_cutoff_receipt ON heimdall_bindings.receipts; DROP FUNCTION no_cutoff_receipt()",
    );
  }
}

export async function qualifyScopedCutoffs(lab, a, b, admin, record) {
  const { authenticate, command, invoke, generation, receipt, confirmed } = management(lab, admin);
  const user = lab.users.reader;
  const profile = "native";
  for (const [selector, targetType] of [
    ["session", "family"],
    ["subject", "human"],
    ["client", "client"],
  ]) {
    lab.report("cutoffs " + selector);
    const { credential: old, finish } = await login(lab, a, b, { user, profile });
    const { credential: sibling } = await login(lab, a, b, {
      user: selector === "subject" ? lab.users.operator : user,
      profile: selector === "client" ? "cli" : profile,
    });
    const cohort =
      selector === "session"
        ? null
        : (
            await login(lab, a, b, {
              user: selector === "client" ? lab.users.operator : user,
              profile: selector === "subject" ? "cli" : profile,
            })
          ).credential;
    const pending = await passwordFlow(lab, a, b, { user, profile });
    assert.notEqual(old.sessionId, sibling.sessionId);
    const [name, target] = {
      session: ["revoke", old.sessionId],
      subject: ["revokeAll", user.id],
      client: ["revokeByClient", old.clientId],
    }[selector];

    if (selector === "client") {
      const refused = command(name, target);
      const epoch = await generation();
      const journal = await decisionCheckpoint(lab, "sessions.revoke_by_client", null, record);
      await invoke(b, refused, "forbidden", old);
      assert.deepEqual(await receipt(refused), []);
      assert.deepEqual(await generation(), epoch);
      const events = await journal();
      assert.deepEqual(
        events.map(({ outcome }) => outcome),
        ["deny"],
      );
      record(
        "I5",
        "unauthorized-client-revocation",
        selector,
        "forbidden",
        ["unchanged-generation"],
        { operationId: refused.key, receiptIds: events.map(({ eventId }) => eventId) },
      );
    }

    const failed = command(name, target);
    const baseline = await generation();
    await withReceiptOutage(lab.sql, async () => {
      await invoke(a, failed, "audit_unavailable");
      assert.deepEqual(await generation(), baseline);
      assert.deepEqual(await receipt(failed), []);
    });
    await authenticate(b, old);
    record(
      "I5",
      "audit-failure-during-revocation",
      selector,
      "unavailable",
      ["unchanged-generation", "no-success-response"],
      { operationId: failed.key },
    );

    const cutoff = command(name, target);
    const rotations = await rotationState(lab, old);
    const priorFamilies = await families(lab);
    const { acknowledgement, acknowledged, arrived } = await withGate(async (gate) => {
      const refreshing = b.call("refresh", { credential: old }, "unauthenticated", {
        refreshGate: gate.url,
      });
      try {
        const arrived = await arrivalBefore(gate, refreshing);
        const acknowledgement = await invoke(a, cutoff);
        const acknowledged = performance.now();
        assert(acknowledged >= arrived);
        gate.release();
        await refreshing;
        return { acknowledgement, acknowledged, arrived };
      } finally {
        gate.release();
        await refreshing.catch(() => {});
      }
    });
    assert(acknowledged >= arrived && arrived > 0);
    const stored = await confirmed(cutoff, acknowledgement, targetType);
    assert.deepEqual(await rotationState(lab, old), rotations);
    // A family-only cutoff preserves a different unfinished sign-in. For the
    // revoked family, replay its original registration callback as well.
    const stale = selector === "session" ? finish : pending;
    await b.call("advance", stale, "unauthenticated");
    assert.deepEqual(await families(lab), priorFamilies);
    if (selector === "session") {
      const independent = await b.call("advance", pending);
      assert.equal(independent.kind, "completed");
      assert.notEqual(independent.session.sessionId, old.sessionId);
      await authenticate(a, independent.session);
    }
    record(
      "I5",
      "concurrent-login-and-refresh",
      selector,
      "unauthenticated",
      ["no-stale-registration", "no-stale-refresh"],
      { operationId: cutoff.key, receiptIds: stored },
    );

    await authenticate(b, old, "revoked", "unauthenticated");
    await b.call("refresh", { credential: old }, "unauthenticated");
    if (cohort) {
      await authenticate(a, cohort, "revoked", "unauthenticated");
      await a.call("refresh", { credential: cohort }, "unauthenticated");
    }
    const alive = await authenticate(b, sibling);
    assert.equal(alive.clientId, sibling.clientId);
    const { credential: fresh } = await login(lab, a, b, { user, profile });
    assert.equal(fresh.clientId, old.clientId);
    assert.notEqual(fresh.sessionId, old.sessionId);
    record(
      "I5",
      "scoped-session-cutoffs",
      selector,
      "unauthenticated",
      ["confirmed-cutoff", "old-family-refused", "sibling-session-usable", "fresh-login-usable"],
      { operationId: cutoff.key, receiptIds: stored },
    );

    const current = await generation();
    const replay = await invoke(b, cutoff);
    assert(replay.replayed && replay.revision === acknowledgement.revision);
    assert.deepEqual(await generation(), current);
    assert.deepEqual(await confirmed(cutoff, acknowledgement, targetType), stored);
    const usable = await authenticate(a, fresh);
    assert.equal(usable.subject, user.id);
    const refreshed = await a.call("refresh", { credential: fresh });
    assert.equal(refreshed.sessionId, fresh.sessionId);
    record("I5", "replay-revocation", selector, "idempotent", ["post-cutoff-login-survives"], {
      operationId: cutoff.key,
      receiptIds: stored,
    });
  }
}

async function businessOperation(lab, subjects) {
  const { sql } = lab;
  const { workspace: north, south: workspace } = subjects;
  const actor = "cutoff-product";
  const target = randomUUID();
  await sql.query(
    "INSERT INTO ledger.invoices(workspace_id,invoice_id,total_cents) VALUES($1,$3,510),($2,$3,780)",
    [workspace, north, target],
  );
  const read = async () => {
    const { rows } = await sql.query(
      `
      SELECT workspace_id,total_cents,version,
        (SELECT count(*)::int FROM ledger.jobs WHERE ledger.jobs.workspace_id=invoice.workspace_id
          AND ledger.jobs.invoice_id=invoice.invoice_id) AS jobs
      FROM ledger.invoices AS invoice WHERE invoice_id=$1 ORDER BY total_cents
    `,
      [target],
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[1], { workspace_id: north, total_cents: 780, version: 1, jobs: 0 });
    return rows[0];
  };
  const args = () => ({ actor, workspace, target, key: randomUUID() });
  const save = (worker, request, expected, settings) =>
    worker.call("product.save", request, expected, settings);
  const changed = async (prior, request, response) => {
    assert.deepEqual(response, { receipt: request.key });
    assert.deepEqual(await read(), { ...prior, version: prior.version + 1, jobs: prior.jobs + 1 });
    const rows = await sql.query(
      "SELECT operation_id FROM ledger.jobs WHERE operation_id=$1 AND workspace_id=$2 AND invoice_id=$3",
      [request.key, workspace, target],
    );
    assert.equal(rows.rowCount, 1);
    return rows.rows[0].operation_id;
  };
  return { actor, workspace, read, args, save, changed };
}

async function epochOutage(lab, run) {
  const role = new URL(lab.db.writerURL).username;
  assert.match(role, /^heimdall_identity_[a-f0-9]{24}_writer$/);
  await lab.sql.query("REVOKE SELECT ON heimdall_bindings.epochs FROM " + role);
  try {
    await run();
  } finally {
    await lab.sql.query("GRANT SELECT ON heimdall_bindings.epochs TO " + role);
  }
}

export async function qualifyImmediateCutoffs(lab, a, b, subjects, record) {
  const { authenticate, command, invoke, confirmed } = management(lab, subjects.credential);
  const { actor, workspace, read, args, save, changed } = await businessOperation(lab, subjects);
  const operator = lab.users.operator;
  for (const profile of clients) {
    lab.report("immediate revocation " + profile);
    const { credential: old } = await login(lab, a, b, { profile, actor });
    const { credential: sibling } = await login(lab, a, b, { profile, actor: "sibling" });
    assert.equal(old.clientId, sibling.clientId);
    assert.notEqual(old.sessionId, sibling.sessionId);

    const control = args();
    const starting = await read();
    await changed(starting, control, await save(b, control));
    const baseline = await read();
    const request = args();
    const issued = await families(lab);
    const rotation = await rotationState(lab, old);
    const cutoff = command("revoke", old.sessionId);
    const ack = await invoke(a, cutoff);
    const acknowledged = performance.now();
    assert.equal(ack.status, "confirmed");
    const protectedAt = performance.now();
    await save(b, request, "unauthenticated");
    const refreshAt = performance.now();
    await b.call("refresh", { credential: old }, "unauthenticated");
    assert(acknowledged <= protectedAt && protectedAt <= refreshAt);
    assert.deepEqual(await read(), baseline);
    assert.deepEqual(await families(lab), issued);
    assert.deepEqual(await rotationState(lab, old), rotation);
    const stored = await confirmed(cutoff, ack, "family");
    record(
      "I6",
      "first-post-commit-request",
      profile,
      "unauthenticated",
      ["causal-order", "no-wait", "no-protected-write"],
      { workspace, operationId: request.key, receiptIds: stored },
    );
    record(
      "I6",
      "refresh-after-cutoff",
      profile,
      "unauthenticated",
      ["causal-order", "no-wait", "no-new-family"],
      { workspace, operationId: old.sessionId, receiptIds: stored },
    );

    const alive = await authenticate(b, sibling, actor);
    assert.equal(alive.issuer, lab.stack.issuer);
    assert.equal(alive.subject, operator.id);
    assert.equal(alive.clientId, sibling.clientId);
    const allowed = args();
    const allowedReceipt = await changed(baseline, allowed, await save(b, allowed));
    record(
      "I6",
      "sibling-survival",
      profile,
      "authorized",
      ["surviving-credential", "verified-scope"],
      { workspace, operationId: allowed.key, receiptIds: [allowedReceipt, ...stored] },
    );

    const duringOutage = args();
    const preOutage = await read();
    const earlierFamilies = await families(lab);
    const earlierRotation = await rotationState(lab, sibling);
    await epochOutage(lab, async () => {
      // The peer still holds the principal that authorized the write above.
      await save(b, duringOutage, "unavailable");
      await a.call("refresh", { credential: sibling }, "unavailable");
      assert.deepEqual(await read(), preOutage);
      assert.deepEqual(await families(lab), earlierFamilies);
      assert.deepEqual(await rotationState(lab, sibling), earlierRotation);
      record(
        "I6",
        "revocation-store-outage",
        profile,
        "unavailable",
        ["no-protected-write", "no-cached-allow"],
        { workspace, operationId: duringOutage.key },
      );
      record("I6", "refresh-store-outage", profile, "unavailable", ["no-new-family"], {
        workspace,
        operationId: sibling.sessionId,
      });
    });
    const recovered = args();
    await changed(preOutage, recovered, await save(b, recovered));
  }

  lab.report("immediate revocation in-flight browser work");
  const { credential: old } = await login(lab, a, b, { profile: "browser", actor });
  const started = args();
  const prior = await read();
  const journal = await decisionCheckpoint(lab, "invoice.approve", workspace, record);
  await withGate(async (gate) => {
    const work = save(b, started, undefined, { writeGate: gate.url });
    try {
      const authorizedAt = await arrivalBefore(gate, work);
      const approvals = await journal();
      assert.deepEqual(
        approvals.map(({ outcome }) => outcome),
        ["allow"],
      );
      assert.deepEqual(await read(), prior);
      const cutoff = command("revoke", old.sessionId);
      const ack = await invoke(a, cutoff);
      assert.equal(ack.status, "confirmed");
      assert(performance.now() >= authorizedAt);
      assert.deepEqual(await read(), prior);
      gate.release();
      const receipt = await changed(prior, started, await work);
      const finished = await read();
      const denied = args();
      await save(b, denied, "unauthenticated");
      assert.deepEqual(await read(), finished);
      const stored = await confirmed(cutoff, ack, "family");
      record(
        "I6",
        "in-flight-work",
        "browser",
        "completed",
        ["separately-authorized", "no-post-cutoff-allow"],
        {
          workspace,
          operationId: started.key,
          receiptIds: [approvals[0].eventId, ...stored, receipt],
        },
      );
    } finally {
      gate.release();
      await work.catch(() => {});
    }
  });
}
