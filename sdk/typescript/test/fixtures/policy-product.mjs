import { HeimdallError } from "@techsavvyash/heimdall-sdk";

// Two transport handlers from separate products exercise the same SDK entry
// point. A server with one workspace never routes by untrusted request input.
export async function productRequest(q, pool, product, fixed, app, actor, run, call, beforeWrite) {
  if (fixed && q.workspace && q.workspace !== fixed) throw new HeimdallError("forbidden");
  const workspace = fixed ?? q.workspace;
  const tenant = await run(app.tenant(workspace));
  if (q.op === "product.read") {
    const ledger = product === "ledger";
    await run(tenant.require(actor, ledger ? "invoice.read" : "ticket.read", call));
    const { rows } = await pool.query(
      ledger
        ? "SELECT total_cents::text AS value FROM ledger.invoices WHERE workspace_id=$1 AND invoice_id=$2"
        : "SELECT summary AS value FROM support.tickets WHERE workspace_id=$1 AND ticket_id=$2",
      [workspace, q.target],
    );
    if (rows.length !== 1) throw new HeimdallError("not_found");
    return rows[0];
  }
  if (product !== "ledger") throw new HeimdallError("invalid_argument");
  if (q.op === "product.save") {
    await run(tenant.require(actor, "invoice.approve", call));
    await beforeWrite?.();
    const { rows } = await pool.query(
      `WITH changed AS (
   UPDATE ledger.invoices SET version=version+1 WHERE workspace_id=$1 AND invoice_id=$2 RETURNING workspace_id,invoice_id
  ) INSERT INTO ledger.jobs SELECT workspace_id,invoice_id,$3 FROM changed RETURNING operation_id AS receipt`,
      [workspace, q.target, q.key],
    );
    if (rows.length !== 1) throw new HeimdallError("not_found");
    return rows[0];
  }
  throw new HeimdallError("invalid_argument");
}
