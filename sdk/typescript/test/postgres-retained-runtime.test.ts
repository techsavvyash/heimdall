import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { expect, test, vi } from "vitest";
import { PostgresAudit } from "../src/internal/postgres/audit.js";
import { validateAuditShape } from "../src/internal/audit-shape.js";
import { validateAuditEvent } from "../src/internal/audit.js";
const root = new URL("../../../contracts/fixtures/", import.meta.url);
const fixture = JSON.parse(readFileSync(new URL("retained-runtime.json", root), "utf8")) as {
  cases: {
    name: string;
    operation: string;
    base: string;
    patch?: Record<string, unknown>;
    expected: string;
    before?: string;
    stable?: boolean;
  }[];
  loss: Record<string, unknown>;
};
const snapshot = JSON.parse(readFileSync(new URL("retained-writes.json", root), "utf8"))
  .snapshot as string;
const bases = () =>
  JSON.parse(readFileSync(new URL("audit-capacity-writes.json", root), "utf8")) as Record<
    string,
    Record<string, unknown>
  >;
function snapshotChildren(permissions = ["invoice.read", "invoice.approve"]) {
  const parentDecisionId = randomUUID();
  const requestId = randomUUID();
  const request = bases().request!;
  return permissions.map((permission) => ({
    ...request,
    target: { type: "workspace", id: "tenant-1" },
    action: permission,
    permission,
    eventId: randomUUID(),
    decisionId: randomUUID(),
    parentDecisionId,
    requestId,
    attributes: { workspaceRevision: "23" },
  }));
}

function validate(event: Record<string, unknown>) {
  validateAuditShape(event);
  validateAuditEvent(event as Parameters<typeof validateAuditEvent>[0], "sdk", () => false);
}

test("the retained snapshot writer validates the whole group before admission", async () => {
  const pool = new Pool();
  const connect = vi.spyOn(pool, "connect");
  const port = PostgresAudit.forRetainedRuntime(pool, "ledger", "production", [], validate);
  const [first, second] = snapshotChildren();
  try {
    for (const invalid of [
      { ...second, source: "product" },
      { ...second, requestId: "another-snapshot" },
      { ...second, eventId: first!.eventId },
      { ...second, actor: null },
    ])
      await expect(
        port.appendBatch([first!, invalid], new AbortController().signal),
      ).rejects.toThrow("invalid_argument");
    expect(connect).not.toHaveBeenCalled();
  } finally {
    await pool.end();
  }
});

test.skipIf(!process.env.HEIMDALL_TEST_RETAINED_RUNTIME_URL)(
  "strict v4 retained runtime operations",
  async () => {
    const pool = new Pool({ connectionString: process.env.HEIMDALL_TEST_RETAINED_RUNTIME_URL });
    const admin = new Pool({ connectionString: process.env.HEIMDALL_TEST_RETAINED_RUNTIME_ADMIN });
    const port = PostgresAudit.forRetainedRuntime(pool, "ledger", "production", ["siem"], validate);
    try {
      if (process.env.HEIMDALL_TEST_RETAINED_RUNTIME_REJECT === "1") {
        await assert.rejects(port.append(bases().ordinary!), { code: "unavailable" });
        const f = bases();
        await assert.rejects(port.recover(f.terminal!, f.administration!, 2001), {
          code: "unavailable",
        });
        await assert.rejects(port.scanPendingDecisions(2001, null, 1), { code: "unavailable" });
        await assert.rejects(port.readResolution("decision-1"), { code: "unavailable" });
        return;
      }
      if (process.env.HEIMDALL_TEST_RETAINED_RUNTIME_LOSS === "1") {
        const event = { ...bases().ordinary, ...fixture.loss };
        if (process.env.HEIMDALL_TEST_RETAINED_RUNTIME_FAULT === "1") {
          await assert.rejects(port.append(event), { code: "outcome_unknown" });
          return;
        }
        const receipt = await port.append(event);
        assert.deepEqual(await port.resolveReceipt(event), receipt);
        return;
      }
      if (process.env.HEIMDALL_TEST_RETAINED_RUNTIME_FRESH === "1") {
        // The upgrade lab already migrated these two records from v3. The
        // fresh managed lab starts empty and writes them through the same port.
        const initial = bases();
        await port.append(initial.ordinary!);
        await port.append(initial.request!);
      }
      for (const c of fixture.cases) {
        if (c.before) await admin.query(c.before);
        const before = (await admin.query(snapshot)).rows;
        const f = bases();
        const event = { ...f[c.base], ...c.patch };
        let status = "receipt";
        try {
          switch (c.operation) {
            case "append": {
              const receipt = await port.append(event);
              assert.deepEqual(await port.resolveReceipt(event), receipt);
              break;
            }
            case "recover":
              await port.recover(f.terminal!, f.administration!, 2001);
              break;
            case "scan":
              status =
                (await port.scanPendingDecisions(2001, null, 1)).items.length === 0
                  ? "empty"
                  : "items";
              break;
            case "resolution":
              status = (await port.readResolution("decision-1"))?.state ?? "absent";
              break;
            case "inspect":
              status = (await port.inspect("tenant-1", "ordinary"))?.state ?? "absent";
              break;
            case "eligibility":
              status = (await port.eligibility("tenant-1", "ordinary", 3001, 1000)) ?? "absent";
              break;
            default:
              throw new Error("unknown operation");
          }
        } catch (error) {
          status = (error as Error).message;
        }
        expect({ name: c.name, status }).toEqual({ name: c.name, status: c.expected });
        if (c.stable) assert.deepEqual((await admin.query(snapshot)).rows, before);
      }
      const requested = snapshotChildren();
      const batchSignal = new AbortController().signal;
      const limits = await admin.query<{ row_limit: string }>(
        "SELECT row_limit::text FROM heimdall_retention.capacity WHERE singleton",
      );
      const beforeBatch = (await admin.query(snapshot)).rows;
      try {
        // One decision fits. The second would overflow after event and delivery writes.
        await admin.query(
          `WITH changed AS (UPDATE heimdall_retention.capacity SET row_limit=used_rows+reserved_rows+4 WHERE singleton RETURNING row_limit)
           UPDATE heimdall_retention.upgrade SET row_limit=(SELECT row_limit FROM changed)`,
        );
        await assert.rejects(port.appendBatch(requested, batchSignal), {
          code: "audit_unavailable",
        });
      } finally {
        await admin.query(
          `WITH changed AS (UPDATE heimdall_retention.capacity SET row_limit=$1 WHERE singleton RETURNING row_limit)
           UPDATE heimdall_retention.upgrade SET row_limit=(SELECT row_limit FROM changed)`,
          [limits.rows[0]!.row_limit],
        );
      }
      assert.deepEqual((await admin.query(snapshot)).rows, beforeBatch);

      const receipts = await port.appendBatch(requested, batchSignal);
      assert.deepEqual(await port.appendBatch(requested, batchSignal), receipts);
      assert.deepEqual(
        await Promise.all(requested.map((event) => port.resolveReceipt(event))),
        receipts,
      );
      const completed = requested.map((event) => ({
        ...event,
        eventId: randomUUID(),
        eventType: "heimdall.authorization.completed",
        outcome: "allow",
      }));
      await assert.rejects(
        port.appendBatch(
          [completed[0]!, { ...completed[1]!, attributes: { workspaceRevision: "24" } }],
          batchSignal,
        ),
        { code: "audit_unavailable" },
      );
      assert.equal((await port.readResolution(requested[0]!.decisionId))?.state, "pending");
      const terminalReceipts = await port.appendBatch(completed, batchSignal);
      assert.deepEqual(await port.appendBatch(completed, batchSignal), terminalReceipts);
      assert.deepEqual(
        await Promise.all(completed.map((event) => port.resolveReceipt(event))),
        terminalReceipts,
      );

      // The v3 upgrade fixture intentionally uses a smaller byte budget.
      if (process.env.HEIMDALL_TEST_RETAINED_RUNTIME_FRESH === "1") {
        const oversized = snapshotChildren(
          Array.from({ length: 257 }, (_, index) => "invoice.action_" + index),
        );
        await assert.rejects(port.appendBatch(oversized, batchSignal), {
          code: "invalid_argument",
        });
        const oversizedIds = oversized.map((event) => event.eventId);
        const rejectedRows = await admin.query(
          "SELECT event_id FROM heimdall.audit_events WHERE product_id=$1 AND environment=$2 AND event_id=ANY($3::text[])",
          ["ledger", "production", oversizedIds],
        );
        assert.deepEqual(rejectedRows.rows, []);

        const maxRequests = oversized.slice(0, 256);
        const maxRequested = await port.appendBatch(maxRequests, batchSignal);
        assert.deepEqual(
          maxRequested.map((receipt) => receipt.eventId),
          maxRequests.map((event) => event.eventId),
        );
        const maxCompletions = [...maxRequests].reverse().map((event, index) => ({
          ...event,
          eventId: randomUUID(),
          eventType: "heimdall.authorization.completed",
          outcome: index % 2 === 0 ? "allow" : "deny",
        }));
        const maxCompleted = await port.appendBatch(maxCompletions, batchSignal);
        assert.deepEqual(
          maxCompleted.map((receipt) => receipt.eventId),
          maxCompletions.map((event) => event.eventId),
        );

        // Read every receipt from the committed source and retained decision index.
        const maxReceipts = [...maxRequested, ...maxCompleted];
        const { rows: maxReadback } = await admin.query(
          `SELECT e.product_id AS "productId", e.environment, e.event_id AS "eventId",
           e.recorded_at::text AS "recordedAt", encode(e.payload_digest,'hex') AS "payloadDigest"
         FROM unnest($3::text[]) WITH ORDINALITY AS batch(wanted_id, position)
         JOIN heimdall.audit_events e ON e.product_id=$1 AND e.environment=$2 AND e.event_id=batch.wanted_id
         JOIN heimdall_retention.event_identities i USING(product_id,environment,event_id)
         JOIN heimdall_retention.decision_identities d USING(product_id,environment,decision_id)
         WHERE i.payload_digest=e.payload_digest AND i.recorded_at=e.recorded_at
           AND d.resolution='completed'
           AND (i.kind='request' AND d.request_event_id=e.event_id AND d.requested_at=e.recorded_at
             OR i.kind='terminal' AND d.terminal_event_id=e.event_id AND d.resolved_at=e.recorded_at)
         ORDER BY batch.position`,
          ["ledger", "production", maxReceipts.map((receipt) => receipt.eventId)],
        );
        assert.deepEqual(
          maxReadback,
          maxReceipts.map((receipt) => ({ ...receipt, recordedAt: String(receipt.recordedAt) })),
        );
      }
      await expect(port.append(bases().ordinary!, AbortSignal.abort())).rejects.toThrow(
        "cancelled",
      );
      await expect(pool.query("DELETE FROM heimdall_retention.event_identities")).rejects.toThrow(
        "permission denied",
      );
      await expect(
        pool.query("UPDATE heimdall_retention.capacity SET row_limit=row_limit+1"),
      ).rejects.toThrow("permission denied");
    } finally {
      await pool.end();
      await admin.end();
    }
  },
  30_000,
);
