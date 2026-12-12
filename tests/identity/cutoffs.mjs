import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { login, passwordFlow } from "./lab.mjs";

export async function cutoffs(lab, a, b, { credential: admin, reader, south, cli }) {
  const { sql } = lab;
  const credential = async (user, profile) =>
    (await login(lab, a, b, { actor: "control", user, profile })).credential;
  const authenticate = (p, credential, actor = "subject", error) =>
    p.call("authenticate", { actor, credential }, error);
  const rejected = async (p, credential) => {
    await authenticate(p, credential, "revoked", "unauthenticated");
    await p.call("refresh", { credential }, "unauthenticated");
  };
  const operator = lab.users.operator;
  const user = lab.users.reader;
  const mobile = await credential(user, "native");
  const sibling = await credential(user, "cli");
  const other = await credential(operator, "native");
  const command = (op, target) => ({ op, target, actor: "manager", key: randomUUID() });
  const invoke = async (p, { op, ...params }, error, who = admin) => {
    await authenticate(p, who, params.actor);
    return p.call(op, params, error);
  };
  const epoch = async () =>
    (await sql.query("SELECT epoch FROM heimdall_bindings.epochs ORDER BY scope")).rows;
  const count = async () =>
    (await sql.query("SELECT count(*)::int AS n FROM heimdall_bindings.families")).rows[0].n;
  const receipt = async (key) =>
    (
      await sql.query(
        "SELECT revision,target_type FROM heimdall_bindings.receipts WHERE operation_id=$1",
        [key],
      )
    ).rows;
  const confirmed = async (p, params, selector) => {
    const result = await invoke(p, params);
    assert.equal(result.status, "confirmed");
    assert(!result.replayed && result.revision > 0);
    assert.deepEqual(await receipt(params.key), [
      { target_type: selector, revision: String(result.revision) },
    ]);
    return result.revision;
  };
  const repeat = async (p, params, revision, fresh) => {
    const current = await epoch();
    const replay = await invoke(p, params);
    assert(replay.replayed && replay.revision === revision);
    assert.deepEqual(await epoch(), current);
    await authenticate(p, fresh);
  };
  const baseline = await epoch();
  const unauthorized = command("revokeByClient", sibling.clientId);
  await invoke(b, unauthorized, "forbidden", reader);
  assert.deepEqual(await receipt(unauthorized.key), []);
  assert.deepEqual(await epoch(), baseline);
  const single = command("revoke", mobile.sessionId);
  await sql.query(`CREATE FUNCTION blocked_receipt() RETURNS trigger LANGUAGE plpgsql AS
   'BEGIN RAISE EXCEPTION ''receipt unavailable''; END';
   CREATE TRIGGER blocked_receipt BEFORE INSERT ON heimdall_bindings.receipts
   FOR EACH ROW EXECUTE FUNCTION blocked_receipt();`);
  try {
    await invoke(a, single, "audit_unavailable");
    assert.deepEqual(await epoch(), baseline);
    assert.deepEqual(await receipt(single.key), []);
  } finally {
    await sql.query(
      "DROP TRIGGER blocked_receipt ON heimdall_bindings.receipts; DROP FUNCTION blocked_receipt()",
    );
  }
  await authenticate(b, mobile, "cached");
  const revision = await confirmed(a, single, "family");
  // Recheck before serving a privileged request even if the product passes a
  // principal it authenticated before the commit.
  await b.call(
    "can",
    { actor: "cached", workspace: south, permission: "invoice.read" },
    "unauthenticated",
  );
  await rejected(b, mobile);
  await authenticate(a, other);
  await authenticate(b, sibling);
  const fresh = await credential(user, "native");
  await repeat(b, single, revision, fresh);

  const pending = await passwordFlow(lab, a, b, { user, profile: "native" });
  const all = command("revokeAll", user.id);
  const prior = await count();
  const person = await confirmed(b, all, "human");
  await rejected(a, fresh);
  await rejected(a, reader);
  await rejected(b, sibling);
  await b.call("advance", pending, "unauthenticated");
  assert.equal(await count(), prior);
  await authenticate(a, other);
  const current = await credential(user, "native");
  await repeat(a, all, person, current);

  const attempt = await passwordFlow(lab, b, a, { user: operator, profile: "native" });
  const match = command("revokeByClient", other.clientId);
  const group = await confirmed(a, match, "client");
  await rejected(b, current);
  await rejected(b, other);
  await a.call("advance", attempt, "unauthenticated");
  const survivor = await credential(operator, "native");
  await repeat(b, match, group, survivor);
  await authenticate(b, admin, "admin");
  const action = { actor: "admin", workspace: south, permission: "invoice.read" };
  assert.equal((await b.call("can", action)).allowed, true);

  const role = new URL(lab.db.writerURL).username;
  assert.match(role, /^[a-z0-9_]+$/);
  const remaining = await count();
  await sql.query("REVOKE SELECT ON heimdall_bindings.epochs FROM " + role);
  try {
    await b.call("can", action, "unavailable");
    for (const c of [admin, cli, survivor]) {
      await authenticate(a, c, "offline", "unavailable");
      await b.call("refresh", { credential: c }, "unavailable");
    }
    assert.equal(await count(), remaining);
  } finally {
    await sql.query("GRANT SELECT ON heimdall_bindings.epochs TO " + role);
  }
  await authenticate(a, survivor);
  await authenticate(b, admin, "admin");
  assert.equal((await b.call("can", action)).allowed, true);
}
