package postgres

import (
	"context"
	"database/sql"
	"strings"

	"github.com/lib/pq"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// The retained runtime transaction holds admission and capacity locks through
// commit. The same retained-row checks run for every event and original request.
var admittedSnapshotReadSQL = `WITH ids AS (
	SELECT DISTINCT unnest($3::text[]) AS event_id
)
SELECT ids.event_id, history.* FROM ids CROSS JOIN LATERAL (` + strings.NewReplacer(
	capacityReadinessSQL, "SELECT true AS ready",
	"$5", "$1",
	"$6", "$2",
	"$7", "ids.event_id",
).Replace(eligibilityReadSQL) + ") history"

func (a *RetainedRuntimeAudit) AppendSnapshotBatch(ctx context.Context, events []map[string]any) ([]contract.AuditReceipt, error) {
	if ctx == nil || len(events) == 0 || len(events) > contract.MaxAuditSnapshotChildren {
		return nil, contract.ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	prepared := make([]*preparedAudit, len(events))
	snapshots := make([]map[string]any, len(events))
	ids := make([]string, len(events))
	decisions := make([]string, len(events))
	for i, event := range events {
		p, err := a.audit.prepare(event)
		if err != nil {
			return nil, err
		}
		prepared[i], snapshots[i], ids[i] = p, p.snapshot, p.receipt.EventID
	}
	if err := contract.ValidateAuditSnapshotBatch(snapshots); err != nil {
		return nil, err
	}
	for i, event := range snapshots {
		decisions[i] = event["decisionId"].(string)
	}
	err := a.audit.retainedWriteTransaction(ctx, func(ctx context.Context, tx *sql.Tx) error {
		bindings, err := a.audit.readSnapshotDecisions(ctx, tx, decisions)
		if err != nil {
			return err
		}
		requested := snapshots[0]["eventType"] == "heimdall.authorization.requested"
		var originals []string
		if !requested {
			originals = make([]string, 0, len(bindings))
			for _, binding := range bindings {
				if binding.state == "pending" {
					originals = append(originals, binding.requestID)
				}
			}
		}
		history, err := a.audit.readSnapshotHistory(ctx, tx, append(ids, originals...))
		if err != nil {
			return err
		}
		read := func(id string) (*RetainedEventInspection, error) {
			entry, found := history[id]
			if !found {
				return nil, contract.ErrAuditUnavailable
			}
			return entry, nil
		}
		decision := func(id string) (*retainedDecision, error) { return bindings[id], nil }
		fresh := make([]*preparedAudit, 0, len(prepared))
		decisions := make([]contract.AuditDecisionBinding, 0, len(prepared))
		for _, event := range prepared {
			plan, err := planRetainedAppend(event, read, decision)
			if err != nil {
				return err
			}
			if plan == nil {
				continue
			}
			members := []map[string]any{event.snapshot}
			if !requested {
				members = append(members, history[plan.ids[0]].Event)
			}
			binding, err := contract.BindAuditDecision(a.audit.product, a.audit.environment, members)
			if err != nil {
				return err
			}
			fresh, decisions = append(fresh, event), append(decisions, *binding)
		}
		return a.audit.writeSnapshotChildren(ctx, tx, snapshots[0]["tenantId"].(string), requested, fresh, decisions)
	})
	if err != nil {
		return nil, err
	}
	receipts := make([]contract.AuditReceipt, len(prepared))
	for i, event := range prepared {
		receipts[i] = event.receipt
	}
	return receipts, nil
}

// Distinct event and decision IDs in a single phase keep the initial history
// valid throughout the transaction. Decode and verify the same rows as a
// retained individual append, including the original for each completion.
func (a *Audit) readSnapshotHistory(ctx context.Context, tx *sql.Tx, ids []string) (map[string]*RetainedEventInspection, error) {
	rows, err := tx.QueryContext(ctx, admittedSnapshotReadSQL, a.product, a.environment, pq.Array(ids))
	if err != nil {
		return nil, databaseError(ctx)
	}
	defer rows.Close()
	history := make(map[string]*RetainedEventInspection, len(ids))
	for rows.Next() {
		var id string
		var row retainedRow
		var identity, payload []byte
		if err := rows.Scan(&id, &row.Ready, &row.Present, &row.Live, &row.Markers, &row.Tenant, &identity, &payload, &row.Valid); err != nil {
			return nil, databaseError(ctx)
		}
		row.Identity, row.Payload = identity, payload
		entry, err := a.decodeRetainedRow(row, nil, id, false)
		if err != nil {
			return nil, err
		}
		history[id] = entry
	}
	if rows.Err() != nil {
		return nil, databaseError(ctx)
	}
	return history, nil
}

func (a *Audit) readSnapshotDecisions(ctx context.Context, tx *sql.Tx, decisions []string) (map[string]*retainedDecision, error) {
	rows, err := tx.QueryContext(ctx, "SELECT decision_id,request_event_id,resolution FROM heimdall_retention.decision_identities WHERE product_id=$1 AND environment=$2 AND decision_id=ANY($3)", a.product, a.environment, pq.Array(decisions))
	if err != nil {
		return nil, databaseError(ctx)
	}
	defer rows.Close()
	bindings := make(map[string]*retainedDecision, len(decisions))
	for rows.Next() {
		var id string
		var binding retainedDecision
		if err := rows.Scan(&id, &binding.requestID, &binding.state); err != nil {
			return nil, databaseError(ctx)
		}
		bindings[id] = &binding
	}
	if rows.Err() != nil {
		return nil, databaseError(ctx)
	}
	return bindings, nil
}
