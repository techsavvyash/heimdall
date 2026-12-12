package postgres

import (
	"context"
	"database/sql"

	"github.com/lib/pq"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// The group planner has already rejected conflicting retained history. Still
// verify each returned immutable envelope before capacity or identity writes.
func (a *Audit) writeSnapshotEvents(ctx context.Context, tx *sql.Tx, events []*preparedAudit) error {
	if len(events) == 0 {
		return nil
	}
	ids := make([]string, len(events))
	digests := make([]string, len(events))
	times := make([]int64, len(events))
	envelopes := make([]string, len(events))
	expected := make(map[string]contract.AuditReceipt, len(events))
	for i, event := range events {
		r := event.receipt
		ids[i], digests[i], times[i], envelopes[i] = r.EventID, r.PayloadDigest, r.RecordedAt, event.storageEnvelope()
		expected[r.EventID] = r
	}
	rows, err := tx.QueryContext(ctx, `INSERT INTO heimdall.audit_events(product_id,environment,event_id,payload_digest,recorded_at,event)
SELECT $1,$2,e.id,decode(e.digest,'hex'),e.recorded_at,e.payload::jsonb
FROM unnest($3::text[],$4::text[],$5::bigint[],$6::text[]) AS e(id,digest,recorded_at,payload)
ON CONFLICT DO NOTHING RETURNING event_id,payload_digest,recorded_at,event`,
		a.product, a.environment, pq.Array(ids), pq.Array(digests), pq.Array(times), pq.Array(envelopes))
	if err != nil {
		return databaseError(ctx)
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var digest, payload []byte
		var at int64
		if err := rows.Scan(&id, &digest, &at, &payload); err != nil {
			return databaseError(ctx)
		}
		receipt, ok := expected[id]
		if !ok {
			return contract.ErrAuditUnavailable
		}
		if err := a.verifyPreparedReceipt(receipt, digest, at, payload); err != nil {
			return err
		}
		delete(expected, id)
	}
	if rows.Err() != nil {
		return databaseError(ctx)
	}
	if len(expected) != 0 {
		return contract.ErrAuditUnavailable
	}
	if len(a.sinks) == 0 {
		return nil
	}
	routed, err := tx.ExecContext(ctx, `INSERT INTO heimdall.audit_deliveries(product_id,environment,event_id,sink_id)
SELECT $1,$2,events.event_id,sinks.sink_id
FROM unnest($3::text[]) AS events(event_id) CROSS JOIN unnest($4::text[]) AS sinks(sink_id)`, a.product, a.environment, pq.Array(ids), pq.Array(a.sinks))
	if err != nil {
		return databaseError(ctx)
	}
	if n, err := routed.RowsAffected(); err != nil || n != int64(len(ids)*len(a.sinks)) {
		return contract.ErrAuditUnavailable
	}
	return nil
}
