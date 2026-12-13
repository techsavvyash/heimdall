import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { login } from "./lab.mjs";
import { decisionCheckpoint } from "./evidence.mjs";

// The application's policy store and its audit are deliberately outside the SDK.
// The CTE arbitrates concurrent writes, even across separate HTTP handlers.
async function policyStore(sql, workspace, client = "default") {
  await sql.query(`
    CREATE TABLE IF NOT EXISTS product_timeouts(
      workspace text NOT NULL, client text NOT NULL, revision int NOT NULL, age_ms int NOT NULL,
      PRIMARY KEY (workspace,client)
    );
    CREATE TABLE IF NOT EXISTS product_timeout_receipts(
      operation_id uuid PRIMARY KEY, workspace text NOT NULL, client text NOT NULL, subject text NOT NULL,
      expected int NOT NULL, age_ms int NOT NULL, result text NOT NULL
    )`);
  await sql.query("INSERT INTO product_timeouts VALUES($1,$2,1,1800000)", [workspace, client]);
  async function load() {
    const {
      rows: [row],
    } = await sql.query(
      "SELECT revision,age_ms FROM product_timeouts WHERE workspace=$1 AND client=$2",
      [workspace, client],
    );
    return { rules: { [workspace]: { revision: row.revision, authenticationAgeMs: row.age_ms } } };
  }
  async function receipts() {
    return (
      await sql.query(
        "SELECT operation_id,result,age_ms,subject FROM product_timeout_receipts WHERE workspace=$1 AND client=$2 ORDER BY operation_id",
        [workspace, client],
      )
    ).rows;
  }
  async function change(p, credential, expected, age, { authorized, beforeWrite, settings } = {}) {
    const actor = "change";
    const { subject } = await p.call("authenticate", { actor, credential });
    const { allowed } = await p.call(
      "can",
      { actor, workspace, permission: "members.manage" },
      undefined,
      settings ?? (await load()),
    );
    await beforeWrite?.();
    const {
      rows: [row],
    } = await sql.query(
      `
      WITH write AS (UPDATE product_timeouts SET revision=revision+1,age_ms=$3
        WHERE workspace=$1 AND client=$7 AND revision=$2 AND $4 AND $3 BETWEEN 100 AND 28800000 RETURNING 1)
      INSERT INTO product_timeout_receipts
      SELECT $5,$1,$7,$6,$2,$3,
        CASE WHEN NOT $4 THEN 'forbidden' WHEN $3 NOT BETWEEN 100 AND 28800000 THEN 'invalid'
        WHEN EXISTS (SELECT 1 FROM write) THEN 'confirmed' ELSE 'conflict' END RETURNING operation_id,result`,
      [
        workspace,
        expected,
        age,
        allowed && (authorized === undefined || subject === authorized),
        randomUUID(),
        subject,
        client,
      ],
    );
    return row;
  }
  return { load, change, receipts };
}

export async function timeouts(lab, a, b, { workspace, south, credential, reader }) {
  const { sql } = lab;
  const { load, change } = await policyStore(sql, workspace);
  const prior = await load();
  const access = async (p, c, target, settings, error) => {
    await p.call("authenticate", { actor: "policy", credential: c });
    const result = await p.call(
      "can",
      { actor: "policy", workspace: target, permission: "invoice.read" },
      error,
      settings,
    );
    if (!error) assert.equal(result.allowed, true);
  };
  const { credential: mobile } = await login(lab, a, b, { profile: "native" });
  const { credential: cli } = await login(lab, b, a, { profile: "cli" });
  const all = [credential, mobile, cli];
  for (const c of all) await access(a, c, workspace, prior);
  const clocks = async () =>
    (
      await sql.query(
        `SELECT authenticated_at,last_activity,last_seen,idle_ms,absolute_until
      FROM heimdall_bindings.session_records WHERE family_id=$1`,
        [mobile.sessionId],
      )
    ).rows[0];
  const before = await clocks();
  assert(before.authenticated_at);
  await b.call("refresh", { credential: mobile });
  assert.deepEqual(await clocks(), before, "Background refresh changed a deadline");
  await access(b, mobile, workspace, { policyDown: true }, "unavailable");
  await access(
    a,
    credential,
    workspace,
    { rules: { [workspace]: { revision: 2, idleMs: 99 } } },
    "unavailable",
  );
  assert.equal((await change(b, reader, 1, 100)).result, "forbidden");
  assert.equal((await change(a, credential, 1, 28800001)).result, "invalid");
  assert.deepEqual(await load(), prior);
  const results = await Promise.all([change(a, credential, 1, 100), change(b, mobile, 1, 125)]);
  assert.deepEqual(results.map(({ result }) => result).sort(), ["confirmed", "conflict"]);
  const live = await load();
  assert.equal(live.rules[workspace].revision, 2);
  const { rows } = await sql.query(
    "SELECT result,age_ms FROM product_timeout_receipts WHERE workspace=$1",
    [workspace],
  );
  assert.deepEqual(rows.map((r) => r.result).sort(), [
    "confirmed",
    "conflict",
    "forbidden",
    "invalid",
  ]);
  assert.equal(
    live.rules[workspace].authenticationAgeMs,
    rows.find((r) => r.result === "confirmed").age_ms,
  );
  // All three logins now predate the new maximum. At the boundary the SDK's
  // public error tells the caller to authenticate again in the target workspace.
  await delay(130);
  for (const c of all) {
    await access(b, c, workspace, live, "unauthenticated");
    await access(a, c, workspace, prior, "unavailable");
    await access(a, c, south, live);
  }
  assert.deepEqual(await load(), live);
  const active = await sql.query(
    "SELECT revision FROM heimdall_bindings.session_workspace_rules WHERE workspace_id=$1 AND superseded_at IS NULL",
    [workspace],
  );
  assert.deepEqual(
    active.rows.map((r) => Number(r.revision)),
    [2, 2, 2],
  );
  return cli;
}

// Qualification isolates each registered client's policy while preserving the
// original Railway check sequence and output for the process-mode probe.
export async function qualifyTimeouts(lab, a, b, { workspace, south, credential, reader }, record) {
  const { sql, users } = lab;
  const { credential: native } = await login(lab, a, b, { profile: "native" });
  const { credential: cli } = await login(lab, b, a, { profile: "cli" });
  const configs = [];
  for (const [profile, session] of Object.entries({ browser: credential, native, cli })) {
    const store = await policyStore(sql, workspace, session.clientId);
    const unauthorized =
      profile === "browser"
        ? reader
        : (await login(lab, a, b, { profile, user: users.reader, actor: "reader-policy" }))
            .credential;
    configs.push({ profile, session, store, unauthorized });
  }
  const load = async () => {
    const rules = await Promise.all(
      configs.map(async ({ store, session }) => [session.clientId, (await store.load()).rules]),
    );
    return { clientRules: Object.fromEntries(rules) };
  };
  const qualify = async (p, session, target, settings, expected, permission = "invoice.read") => {
    await p.call("authenticate", { actor: "policy", credential: session });
    const result = await p.call(
      "can",
      { actor: "policy", workspace: target, permission },
      expected,
      settings,
    );
    if (expected === undefined) assert.deepEqual(result, { allowed: true });
  };
  for (const { session } of configs) await qualify(a, session, workspace, await load());

  const clocks = async () => {
    const { rows } = await sql.query(
      `SELECT authenticated_at,last_activity,last_seen,idle_ms,absolute_until
       FROM heimdall_bindings.session_records WHERE family_id=$1`,
      [native.sessionId],
    );
    assert.equal(rows.length, 1);
    return rows[0];
  };
  const before = await clocks();
  assert(Number(before.authenticated_at) > 0 && Number(before.idle_ms) > 0);
  const rotated = await b.call("refresh", { credential: native });
  assert.equal(rotated.sessionId, native.sessionId);
  assert.equal(rotated.expiresAt, native.expiresAt);
  assert.deepEqual(await clocks(), before);
  const refreshed = await sql.query(
    `SELECT event_id FROM heimdall_bindings.session_events
     WHERE target=$1 AND client_id=$2 AND event_type='refresh'`,
    [native.sessionId, native.clientId],
  );
  assert.equal(refreshed.rowCount, 1);
  record(
    "I4",
    "refresh-without-activity",
    "native",
    "refreshed",
    ["unchanged-auth-age", "unchanged-idle-deadline", "unchanged-absolute-deadline"],
    { operationId: native.sessionId, receiptIds: [refreshed.rows[0].event_id] },
  );

  await a.call("authenticate", { actor: "operator", credential });
  assert.equal(
    (
      await a.call(
        "add",
        {
          actor: "operator",
          workspace,
          target: users.reader.id,
          roles: ["admin"],
          key: randomUUID(),
        },
        undefined,
        await load(),
      )
    ).status,
    "confirmed",
  );
  for (const [index, { profile, session, store, unauthorized }] of configs.entries()) {
    const prior = await store.load();
    const current = await load();
    await qualify(b, unauthorized, workspace, current, undefined, "members.manage");
    const denied = await store.change(b, unauthorized, 1, 100, {
      authorized: users.operator.id,
      settings: current,
    });
    assert.equal(denied.result, "forbidden");
    assert.deepEqual(await store.load(), prior);
    const [deniedReceipt] = await store.receipts();
    assert.equal(deniedReceipt.operation_id, denied.operation_id);
    assert.equal(deniedReceipt.subject, users.reader.id);
    record("I4", "unapproved-policy-change", profile, "forbidden", ["unchanged-policy"], {
      workspace,
      operationId: denied.operation_id,
      receiptIds: [deniedReceipt.operation_id],
    });

    // Every existing login is old enough before either edit can commit. The
    // first peer request after confirmation immediately tests the new limit.
    const {
      rows: [{ age }],
    } = await sql.query(
      `SELECT (extract(epoch FROM clock_timestamp())*1000)::bigint-authenticated_at AS age
       FROM heimdall_bindings.session_records WHERE family_id=$1`,
      [session.sessionId],
    );
    if (Number(age) < 125) await delay(125 - Number(age) + 1);
    const startWrites = Promise.withResolvers();
    let ready = 0;
    const beforeWrite = () => {
      if (++ready === 2) startWrites.resolve();
      return startWrites.promise;
    };
    let edits;
    try {
      const setup = { authorized: users.operator.id, beforeWrite, settings: current };
      edits = await Promise.all([
        store.change(a, session, 1, 100, setup),
        store.change(b, session, 1, 125, setup),
      ]);
    } finally {
      startWrites.resolve();
    }
    const first = edits.find(({ result }) => result === "confirmed");
    const conflict = edits.find(({ result }) => result === "conflict");
    assert(first && conflict);
    const live = await load();
    await qualify(b, session, workspace, live, "unauthenticated");
    await qualify(a, session, south, live);
    const unedited = configs[index + 1];
    if (unedited) await qualify(a, unedited.session, workspace, live);
    await qualify(a, session, workspace, current, "unavailable");

    const rows = await store.receipts();
    assert.deepEqual(rows.map(({ result }) => result).sort(), [
      "confirmed",
      "conflict",
      "forbidden",
    ]);
    const confirmedReceipt = rows.find((r) => r.operation_id === first.operation_id);
    const conflictReceipt = rows.find((r) => r.operation_id === conflict.operation_id);
    assert.equal(confirmedReceipt.result, "confirmed");
    assert.equal(conflictReceipt.result, "conflict");
    assert.deepEqual(live.clientRules[session.clientId][workspace], {
      revision: 2,
      authenticationAgeMs: confirmedReceipt.age_ms,
    });
    record(
      "I4",
      "edit-workspace-timeout",
      profile,
      "reauthentication-required",
      ["next-request", "south-usable", "policy-audit"],
      { workspace, operationId: first.operation_id, receiptIds: [confirmedReceipt.operation_id] },
    );
    record(
      "I4",
      "concurrent-policy-edits",
      profile,
      "conflict",
      ["no-stale-overwrite", "durable-receipt"],
      {
        workspace,
        operationId: conflict.operation_id,
        receiptIds: [confirmedReceipt.operation_id, conflictReceipt.operation_id],
      },
    );

    const persisted = async () =>
      (
        await sql.query(
          `SELECT revision,authentication_age,superseded_at FROM heimdall_bindings.session_workspace_rules
       WHERE workspace_id=$1 AND client_id=$2 ORDER BY revision`,
          [workspace, session.clientId],
        )
      ).rows;
    const baseline = await persisted();
    assert.equal(Number(baseline.at(-1).revision), 2);
    const checkOutage = await decisionCheckpoint(lab, "invoice.read", workspace, record);
    await qualify(b, session, workspace, { ...current, policyDown: true }, "unavailable");
    const audit = await checkOutage();
    assert.deepEqual(
      audit.map(({ outcome }) => outcome),
      ["unavailable"],
    );
    assert.deepEqual(await store.receipts(), rows);
    assert.deepEqual(await load(), live);
    assert.deepEqual(await persisted(), baseline);
    await qualify(a, session, workspace, live, "unauthenticated");
    record("I4", "policy-store-outage", profile, "unavailable", ["no-write", "no-weaker-policy"], {
      workspace,
      operationId: audit[0].decisionId,
      receiptIds: audit.map(({ eventId }) => eventId),
    });
  }
  return cli;
}
