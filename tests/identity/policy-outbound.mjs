import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID, createHash } from "node:crypto";
import { createServer } from "node:http";
import { secret } from "./lab.mjs";
import { invoice as target, approve } from "./authority-host.mjs";
const digest = () => createHash("sha256").update(randomUUID()).digest("hex");

export async function withConnector(ctx, run) {
  const { host, secrets, workspace } = ctx;
  const calls = [];
  let attempts = 0;
  const token = secret();
  secrets.add(token);
  const receiver = createServer(async (req, res) => {
    attempts++;
    if (req.method !== "POST" || req.headers.authorization !== "Bearer " + token) {
      res.writeHead(401).end();
      return;
    }
    let received = "";
    for await (const bytes of req) received += bytes;
    calls.push(JSON.parse(received));
    res.writeHead(204).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  try {
    host.connection = {
      url: "http://127.0.0.1:" + receiver.address().port,
      token,
      id: randomUUID(),
      account: randomUUID(),
    };
    const { id: connectionId, account: accountId } = host.connection;
    const prepare = (resource, change = {}, settings = {}) => {
      const first = {
        connectionId,
        connectionGeneration: 1,
        accountId,
        destinationId: randomUUID(),
        contentDigest: digest(),
        factsDigest: digest(),
        resource,
      };
      const input = { first, latest: { ...first, ...change }, approved: true, ...settings };
      const key = randomUUID();
      return async (p, actor, expected) => {
        const before = attempts;
        const accepted = calls.length;
        const result = await p.call("policy.guard", { actor, workspace, input, key }, expected);
        const delta = expected ? 0 : 1;
        assert.equal(attempts, before + delta, "Unexpected connector dispatch attempt");
        assert.equal(calls.length, accepted + delta, "Unexpected external side effect");
        if (!expected)
          assert.deepEqual(calls.at(-1), { effect: first, operation: result.operationId });
        return { operationId: result?.operationId ?? key };
      };
    };
    const dispatch = (p, actor, resource, expected, change, settings) =>
      prepare(resource, change, settings)(p, actor, expected);
    return await run(dispatch, prepare);
  } finally {
    delete host.connection;
    receiver.closeAllConnections();
    await new Promise((resolve) => receiver.close(resolve));
  }
}

export async function outbound(ctx, rows, dispatch) {
  const { a, b, humanExecution, reader, bind, auth, host, lab, workspace, observe } = ctx;
  const uses = async () =>
    (
      await lab.sql.query("SELECT count(*)::int AS uses FROM ledger.uses WHERE workspace_id=$1", [
        workspace,
      ])
    ).rows[0].uses;
  const before = await uses();
  const { resource } = rows.invoice;
  const changedAccount = await dispatch(b, "reader", resource, "forbidden", {
    accountId: randomUUID(),
  });
  assert.equal(await uses(), before);
  observe("P6", "changed-connector-account", changedAccount.operationId, "forbidden", [
    "no-dispatch",
    "no-consumption",
  ]);
  const changedTarget = await dispatch(b, "reader", resource, "forbidden", {
    destinationId: randomUUID(),
  });
  const changedFacts = await dispatch(b, "reader", resource, "forbidden", {
    factsDigest: digest(),
  });
  assert.notEqual(changedTarget.operationId, changedFacts.operationId);
  assert.equal(await uses(), before);
  observe("P6", "changed-target-or-facts", changedFacts.operationId, "forbidden", [
    "no-dispatch",
    "no-consumption",
  ]);
  for (const change of [
    { connectionGeneration: 2 },
    { contentDigest: digest() },
    { resource: { ...resource, incarnation: randomUUID() } },
  ])
    await dispatch(b, "reader", resource, "forbidden", change);
  await dispatch(a, "reader", resource, "forbidden", {}, { approved: false });
  await dispatch(b, "reader", resource, "unauthenticated", {}, { age: 1 });
  // Fail the write of the final dispatch check, after authorization has
  // resolved the destination. No successfully recorded intent means no call.
  await ctx.lab.sql.query(`CREATE FUNCTION public.reject_dispatch() RETURNS trigger
   LANGUAGE plpgsql AS $$
   DECLARE encoded text := translate(NEW.event->>'payload','-_','+/');
   BEGIN
    IF convert_from(decode(encoded || repeat('=',(4-length(encoded)%4)%4),'base64'),'utf8')::jsonb->>'action'='guard.dispatch'
    THEN RAISE EXCEPTION 'injected receipt outage'; END IF;
    RETURN NEW;
   END $$;
   CREATE TRIGGER reject_dispatch BEFORE INSERT ON heimdall.audit_events
    FOR EACH ROW EXECUTE FUNCTION public.reject_dispatch()`);
  try {
    await dispatch(b, "reader", resource, "audit_unavailable");
  } finally {
    await ctx.lab.sql.query(
      "DROP TRIGGER reject_dispatch ON heimdall.audit_events; DROP FUNCTION public.reject_dispatch()",
    );
  }
  const sent = await dispatch(a, "reader", resource, undefined, {}, { age: 360000 });
  assert.equal(await uses(), before);
  observe("P6", "guarded-connector-success", sent.operationId, "authorized", [
    "external-credentials",
    "exactly-one-dispatch",
    "no-sdk-consumption",
  ]);
  const execution = humanExecution("reader", reader, {
    targets: [approve, target(resource.incarnation)],
  });
  await bind(execution);
  await auth(execution, "dispatcher");
  const task = host.proofs[execution.workloadEvidence].executionId;
  await dispatch(b, "dispatcher", resource, "forbidden");
  await dispatch(b, "dispatcher", resource, "forbidden", {}, { task: randomUUID() });
  await dispatch(b, "dispatcher", resource, undefined, {}, { task });
  await dispatch(a, "reader", { ...resource, id: randomUUID() }, "forbidden");
}
