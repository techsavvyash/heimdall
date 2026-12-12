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
  const token = secret();
  secrets.add(token);
  const receiver = createServer(async (req, res) => {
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
    const dispatch = async (p, actor, resource, expected, change = {}, settings = {}) => {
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
      const before = calls.length;
      const result = await p.call(
        "policy.guard",
        { actor, workspace, input, key: randomUUID() },
        expected,
      );
      assert.equal(calls.length, before + (expected ? 0 : 1), "Unexpected connector side effect");
      if (!expected)
        assert.deepEqual(calls.at(-1), { effect: first, operation: result.operationId });
    };
    return await run(dispatch);
  } finally {
    delete host.connection;
    receiver.closeAllConnections();
    await new Promise((resolve) => receiver.close(resolve));
  }
}

export async function outbound(ctx, rows, dispatch) {
  const { a, b, humanExecution, reader, bind, auth, host } = ctx;
  const { resource } = rows.invoice;
  for (const change of [
    { accountId: randomUUID() },
    { destinationId: randomUUID() },
    { connectionGeneration: 2 },
    { contentDigest: digest() },
    { factsDigest: digest() },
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
  await dispatch(a, "reader", resource, undefined, {}, { age: 360000 });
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
