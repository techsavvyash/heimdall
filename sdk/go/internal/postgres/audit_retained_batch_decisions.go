package postgres

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"

	"github.com/lib/pq"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const snapshotBindingsSQL = `jsonb_to_recordset($3::jsonb)
b("decisionId" text,"requestEventId" text,"requestedAt" bigint,"terminalEventId" text,"resolvedAt" bigint)`

func (a *Audit) writeSnapshotChildren(ctx context.Context, tx *sql.Tx, tenant string, requested bool, events []*preparedAudit, bindings []contract.AuditDecisionBinding) error {
	if len(events) == 0 {
		return nil
	}
	encoded, err := json.Marshal(bindings)
	if err != nil {
		return contract.ErrAuditUnavailable
	}
	write := func(query string, args ...any) error {
		res, err := tx.ExecContext(ctx, query, append([]any{a.product, a.environment}, args...)...)
		if err != nil {
			return auditCapacityError(ctx, err)
		}
		if count, err := res.RowsAffected(); err != nil || count != int64(len(events)) {
			return contract.ErrAuditUnavailable
		}
		return nil
	}
	if err := a.writeSnapshotEvents(ctx, tx, events); err != nil {
		return err
	}
	group := string(encoded)
	if requested {
		if err := write(`INSERT INTO heimdall.audit_decisions(product_id,environment,decision_id,request_event_id,requested_at)
SELECT $1,$2,b."decisionId",b."requestEventId",b."requestedAt" FROM `+snapshotBindingsSQL, group); err != nil {
			return err
		}
	} else {
		if err := write(`UPDATE heimdall.audit_decisions d SET resolution='completed',terminal_event_id=b."terminalEventId",resolved_at=b."resolvedAt"
FROM `+snapshotBindingsSQL+` WHERE d.product_id=$1 AND d.environment=$2 AND d.decision_id=b."decisionId"
AND d.request_event_id=b."requestEventId" AND d.requested_at=b."requestedAt"
AND d.resolution='pending' AND d.terminal_event_id IS NULL AND d.resolved_at IS NULL`, group); err != nil {
			return err
		}
		// Release the original reservation before charging each completion.
		if err := write(`UPDATE heimdall_capacity.reservations r SET resolution='completed',terminal_event_id=b."terminalEventId"
FROM `+snapshotBindingsSQL+` WHERE r.product_id=$1 AND r.environment=$2 AND r.decision_id=b."decisionId"
AND r.request_event_id=b."requestEventId" AND r.resolution='pending'
AND r.terminal_event_id IS NULL AND r.recovery_event_id IS NULL`, group); err != nil {
			return err
		}
	}
	ids := make([]string, len(events))
	for i, event := range events {
		ids[i] = event.receipt.EventID
	}
	if err := write(`INSERT INTO heimdall_capacity.event_charges(product_id,environment,event_id)
SELECT $1,$2,event_id FROM unnest($3::text[]) AS batch(event_id)`, pq.Array(ids)); err != nil {
		return err
	}
	if requested {
		if err := write(`INSERT INTO heimdall_capacity.reservations(product_id,environment,decision_id,request_event_id)
SELECT $1,$2,b."decisionId",b."requestEventId" FROM `+snapshotBindingsSQL, group); err != nil {
			return err
		}
	}
	sourceIDs := ids
	if !requested {
		sourceIDs = slices.Clone(ids)
		for _, binding := range bindings {
			sourceIDs = append(sourceIDs, binding.RequestEventID)
		}
	}
	sources, err := a.readSnapshotSources(ctx, tx, sourceIDs)
	if err != nil {
		return err
	}
	identities := make([]contract.RetainedIdentity, 0, len(events))
	scope := contract.RetentionScope{ProductID: a.product, Environment: a.environment, TenantID: &tenant}
	for i, event := range events {
		id := event.receipt.EventID
		current := sources[id]
		if current.Digest != event.receipt.PayloadDigest || current.Event["recordedAt"] != float64(event.receipt.RecordedAt) ||
			!slices.Equal(current.Routing, a.sinks) {
			return contract.ErrAuditUnavailable
		}
		members := []contract.RetentionSource{current}
		if !requested {
			members = append(members, sources[bindings[i].RequestEventID])
		}
		verified, err := contract.BuildRetentionIdentities(scope, bindings[i].Resolution, members)
		if err != nil {
			return err
		}
		for _, identity := range verified {
			if identity.EventID == id {
				identities = append(identities, identity)
			}
		}
	}
	if len(identities) != len(events) {
		return contract.ErrAuditUnavailable
	}
	raw, err := json.Marshal(identities)
	if err != nil {
		return contract.ErrAuditUnavailable
	}
	// Retained triggers cross-check measured charge, sink routing and the exact
	// source decision. Existing requested identities remain immutable.
	if err := write(`INSERT INTO heimdall_retention.event_identities(product_id,environment,event_id,tenant_id,recorded_at,payload_digest,kind,decision_id,routing)
SELECT $1,$2,b."eventId",$4,b."recordedAt",decode(b.digest,'hex'),b.kind,b."decisionId",b.routing
FROM jsonb_to_recordset($3::jsonb) b("eventId" text,"recordedAt" bigint,digest text,kind text,"decisionId" text,routing jsonb)`, string(raw), tenant); err != nil {
		return err
	}
	if requested {
		return write(`INSERT INTO heimdall_retention.decision_identities(product_id,environment,decision_id,tenant_id,request_event_id,requested_at,resolution)
SELECT $1,$2,b."decisionId",$4,b."requestEventId",b."requestedAt",'pending' FROM `+snapshotBindingsSQL, group, tenant)
	}
	return write(`UPDATE heimdall_retention.decision_identities d
SET resolution='completed',terminal_event_id=b."terminalEventId",resolved_at=b."resolvedAt"
FROM `+snapshotBindingsSQL+` WHERE d.product_id=$1 AND d.environment=$2 AND d.decision_id=b."decisionId" AND d.tenant_id=$4
AND d.request_event_id=b."requestEventId" AND d.requested_at=b."requestedAt" AND d.resolution='pending'
AND d.terminal_event_id IS NULL AND d.recovery_event_id IS NULL AND d.resolved_at IS NULL`, group, tenant)
}

// The charge lookup verifies every request and terminal (including those whose
// request was written before this batch), and BuildRetentionIdentities checks
// that the delivery count agrees with the exact recorded routing.
func (a *Audit) readSnapshotSources(ctx context.Context, tx *sql.Tx, ids []string) (map[string]contract.RetentionSource, error) {
	rows, err := tx.QueryContext(ctx, `SELECT e.event_id,e.event,e.recorded_at,encode(e.payload_digest,'hex'),c.delivery_rows,
ARRAY(SELECT sink_id FROM heimdall.audit_deliveries d WHERE d.product_id=e.product_id AND d.environment=e.environment AND d.event_id=e.event_id ORDER BY sink_id COLLATE "C")
FROM heimdall.audit_events e JOIN heimdall_capacity.event_charges c USING(product_id,environment,event_id)
WHERE e.product_id=$1 AND e.environment=$2 AND e.event_id=ANY($3::text[])
AND octet_length(e.event::text)<=1500000 AND c.envelope_bytes=octet_length(e.event::text)`, a.product, a.environment, pq.Array(ids))
	if err != nil {
		return nil, databaseError(ctx)
	}
	defer rows.Close()
	sources := make(map[string]contract.RetentionSource, len(ids))
	for rows.Next() {
		var id, digest string
		var at int64
		var raw []byte
		var count int
		var routing pq.StringArray
		if err := rows.Scan(&id, &raw, &at, &digest, &count, &routing); err != nil {
			return nil, databaseError(ctx)
		}
		event, err := a.decodeStored(raw, id, at, digest)
		if err != nil {
			return nil, err
		}
		sources[id] = contract.RetentionSource{Event: event, Digest: digest, Routing: routing, DeliveryRows: count}
	}
	if rows.Err() != nil {
		return nil, databaseError(ctx)
	}
	if len(sources) != len(ids) {
		return nil, contract.ErrAuditUnavailable
	}
	return sources, nil
}
