import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { login } from "./lab.mjs";

// The application's policy store and its audit are deliberately outside the SDK.
// The CTE arbitrates concurrent writes, even across separate HTTP handlers.
async function policyStore(sql, workspace) {
  await sql.query(`
    CREATE TABLE IF NOT EXISTS product_timeouts(
      workspace text PRIMARY KEY, revision int NOT NULL, age_ms int NOT NULL
    );
    CREATE TABLE IF NOT EXISTS product_timeout_receipts(
      operation_id uuid PRIMARY KEY, workspace text NOT NULL, subject text NOT NULL,
      expected int NOT NULL, age_ms int NOT NULL, result text NOT NULL
    )`);
  await sql.query("INSERT INTO product_timeouts VALUES($1,1,1800000)", [workspace]);
  async function load() {
    const {
      rows: [row],
    } = await sql.query("SELECT revision,age_ms FROM product_timeouts WHERE workspace=$1", [
      workspace,
    ]);
    return { rules: { [workspace]: { revision: row.revision, authenticationAgeMs: row.age_ms } } };
  }
  async function change(p, credential, expected, age) {
    const actor = "change";
    const { subject } = await p.call("authenticate", { actor, credential });
    const { allowed } = await p.call(
      "can",
      { actor, workspace, permission: "members.manage" },
      undefined,
      await load(),
    );
    const {
      rows: [row],
    } = await sql.query(
      `
      WITH write AS (UPDATE product_timeouts SET revision=revision+1,age_ms=$3
        WHERE workspace=$1 AND revision=$2 AND $4 AND $3 BETWEEN 100 AND 28800000 RETURNING 1)
      INSERT INTO product_timeout_receipts
      SELECT $5,$1,$6,$2,$3,
        CASE WHEN NOT $4 THEN 'forbidden' WHEN $3 NOT BETWEEN 100 AND 28800000 THEN 'invalid'
        WHEN EXISTS (SELECT 1 FROM write) THEN 'confirmed' ELSE 'conflict' END RETURNING result`,
      [workspace, expected, age, allowed, randomUUID(), subject],
    );
    return row.result;
  }
  return { load, change };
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
  assert.equal(await change(b, reader, 1, 100), "forbidden");
  assert.equal(await change(a, credential, 1, 28800001), "invalid");
  assert.deepEqual(await load(), prior);
  const results = await Promise.all([change(a, credential, 1, 100), change(b, mobile, 1, 125)]);
  assert.deepEqual(results.sort(), ["confirmed", "conflict"]);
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
