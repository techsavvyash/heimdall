import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { secret } from "./lab.mjs";

// The receiver only knows the public delivery protocol and reads committed
// rows through a separate observer. Losing a reply must not create a new ID.
export function decode(row) {
  return JSON.parse(Buffer.from(row.event.payload, "base64url").toString());
}

export async function withDelivery(lab, run) {
  const { sql, db, openWorker, options } = lab;
  const { productId, environment } = options.config;
  const binding = { productId, environment, sinkId: "siem" };
  const url = await db.installExporter();
  const token = secret();
  const key = ({ productId, environment, eventId }) =>
    JSON.stringify([productId, environment, eventId]);
  const received = new Map();
  const outages = [];
  let active;
  let failure;
  let duplicates = 0;

  const sink = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/events");
      assert(req.headers.authorization === "Bearer " + token);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { events, eventIds, ...scope } = JSON.parse(Buffer.concat(chunks).toString());
      assert.deepEqual(scope, binding);
      assert(eventIds.length && new Set(eventIds).size === eventIds.length);
      assert.deepEqual(
        events.map((e) => e.eventId),
        eventIds,
      );
      const { rows } = await sql.query(
        `SELECT e.event, d.state, d.attempts, d.next_attempt_at
         FROM heimdall.audit_events e JOIN heimdall.audit_deliveries d USING(product_id,environment,event_id)
         WHERE d.product_id=$1 AND d.environment=$2 AND d.sink_id=$3 AND d.event_id=ANY($4)`,
        [scope.productId, scope.environment, scope.sinkId, eventIds],
      );
      assert.equal(rows.length, events.length);
      const stored = new Map(rows.map((row) => [decode(row).eventId, row]));
      for (const e of events) {
        const row = stored.get(e.eventId);
        assert(row && row.state === "pending");
        assert.deepEqual(e, decode(row));
        if (active.workspace) assert.equal(e.tenantId, active.workspace);
        assert.equal(e.productId, scope.productId);
        assert.equal(e.environment, scope.environment);
        if (received.has(key(e))) {
          assert.deepEqual(e, received.get(key(e)));
          assert.equal(row.attempts, 2);
          duplicates++;
        } else {
          assert.equal(row.attempts, 1);
          received.set(key(e), e);
        }
      }
      if (active.fail) {
        active.ids = eventIds;
        active.due = Math.max(...rows.map((row) => Number(row.next_attempt_at)));
        // Commit, then fail before replying with a valid receipt.
        res.writeHead(503).end();
      } else {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ ...scope, eventIds }));
      }
    } catch (err) {
      failure = err;
      res.writeHead(500).end();
    }
  });
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  const endpoint = "http://127.0.0.1:" + sink.address().port + "/events";
  async function deliver(language, workspace, fail) {
    const worker = openWorker(language, url);
    const input = {
      ...binding,
      endpoint,
      token,
      tenantId: workspace,
      transportProfile: "loopback",
    };
    active = { workspace, fail, pid: worker.pid };
    try {
      for (let page = 0; page < 120; page++) {
        const result = await worker
          .call("deliver", { input }, fail ? "unavailable" : undefined)
          .finally(() => {
            if (failure) throw failure;
          });
        if (fail) {
          assert(active.ids?.length > 0 && active.due > Date.now());
          return active;
        }
        assert.equal(result.quarantined, 0);
        assert.equal(result.attempted, result.delivered);
        if (!result.attempted) return active;
      }
      throw new Error("SIEM backlog exceeded qualification budget");
    } finally {
      active = undefined;
      await worker.close();
    }
  }

  async function outage(pair, workspace) {
    const start = Date.now();
    const lost = await deliver(pair[0], workspace, true);
    assert(lost.due >= start + 60_000 && lost.due <= Date.now() + 65_000);
    const { rows } = await sql.query(
      `SELECT count(*)::int n FROM heimdall.audit_deliveries
      WHERE state='pending' AND attempts=1 AND delivered_at IS NULL AND event_id=ANY($1) AND product_id=$2 AND environment=$3 AND sink_id=$4`,
      [lost.ids, productId, environment, binding.sinkId],
    );
    assert.equal(rows[0].n, lost.ids.length);
    outages.push({ pair, lost });
  }

  async function recover(observe) {
    for (const { pair, lost } of outages) {
      // Respect the real durable backoff even across worker replacement.
      const wait = lost.due - Date.now();
      if (wait > 0) await delay(wait + 20);
      const next = await deliver(pair[1], lost.workspace, false);
      assert.notEqual(next.pid, lost.pid);
      const { rows } = await sql.query(
        `SELECT count(*)::int n FROM heimdall.audit_deliveries
        WHERE state='delivered' AND delivered_at IS NOT NULL AND attempts=2 AND event_id=ANY($1) AND product_id=$2 AND environment=$3 AND sink_id=$4`,
        [lost.ids, productId, environment, binding.sinkId],
      );
      assert.equal(rows[0].n, lost.ids.length);
      observe(pair, lost, next);
    }
    assert.equal(
      duplicates,
      outages.reduce((n, item) => n + item.lost.ids.length, 0),
    );
    await deliver("ts", undefined, false);
    await deliver("go", undefined, false);
    const { rows } = await sql.query(
      'SELECT event_id AS "eventId", product_id AS "productId", environment, state, delivered_at FROM heimdall.audit_deliveries',
    );
    assert.equal(received.size, rows.length);
    for (const row of rows)
      assert(received.has(key(row)) && row.state === "delivered" && row.delivered_at);
    return { delivered: received.size, replayed: duplicates };
  }
  try {
    return await run({ outage, recover, token });
  } finally {
    sink.closeAllConnections();
    await new Promise((resolve) => sink.close(resolve));
  }
}
