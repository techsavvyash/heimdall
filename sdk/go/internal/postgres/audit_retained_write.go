package postgres

import (
	"context"
	"database/sql"
	"errors"
	"github.com/lib/pq"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"time"
)

// AppendRetained is a prepared compatible writer, not public v4 activation.
// New recovery pairs use RecoverRetained to preserve atomic administration.
func (a *Audit) AppendRetained(ctx context.Context, event map[string]any) (contract.AuditReceipt, error) {
	return a.appendRetainedWith(ctx, event, func(context.Context, *sql.Tx) error { return nil })
}

// Local SDK mutations retain their own operation-key and generation checks.
func (a *Audit) appendRetainedWith(ctx context.Context, event map[string]any, mutate func(context.Context, *sql.Tx) error) (contract.AuditReceipt, error) {
	return a.appendRetainedFinalized(ctx, event, mutate, func(context.Context, *sql.Tx) error { return nil })
}

func (a *Audit) appendRetainedFinalized(ctx context.Context, event map[string]any, mutate, finalize func(context.Context, *sql.Tx) error) (contract.AuditReceipt, error) {
	empty := contract.AuditReceipt{}
	if ctx == nil || mutate == nil || finalize == nil {
		return empty, contract.ErrInvalidArgument
	}
	p, e := a.prepare(event)
	if e != nil {
		return empty, e
	}
	e = a.retainedWriteTransaction(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if e = mutate(ctx, tx); e != nil {
			var known *contract.Error
			if errors.As(e, &known) {
				return known
			}
			var pgerr *pq.Error
			if errors.As(e, &pgerr) && pgerr.Code == "23505" {
				return contract.ErrConflict
			}
			return databaseError(ctx)
		}
		if err := a.appendPreparedRetained(ctx, tx, p); err != nil {
			return err
		}
		return finalize(ctx, tx)
	})
	if e != nil {
		return empty, e
	}
	return p.receipt, nil
}

func (a *Audit) retainedWriteTransaction(ctx context.Context, write func(context.Context, *sql.Tx) error) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if e := contract.CheckCancellation(ctx); e != nil {
		return e
	}
	conn, e := retainedConnection(ctx, a.db, a.retainedRuntime)
	if e != nil {
		return databaseError(ctx)
	}
	defer conn.Close()
	tx, e := conn.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if e != nil {
		return databaseError(ctx)
	}
	defer tx.Rollback()
	if _, e = tx.ExecContext(ctx, "SET LOCAL synchronous_commit='on'"); e != nil {
		return databaseError(ctx)
	}
	if e := a.lockRetainedCapacity(ctx, tx); e != nil {
		return e
	}
	if e = write(ctx, tx); e != nil {
		return e
	}
	if e := contract.CheckCancellation(ctx); e != nil {
		return e
	}
	if e := tx.Commit(); e != nil {
		return contract.ErrOutcomeUnknown
	}
	return nil
}

type retainedDecision struct {
	requestID string
	state     string
}

type retainedAppendPlan struct {
	tenant     *string
	resolution string
	ids        []string
}

func (a *Audit) appendPreparedRetained(ctx context.Context, tx *sql.Tx, p *preparedAudit) error {
	read := func(id string) (*RetainedEventInspection, error) { return a.readRetainedTx(ctx, tx, id) }
	decision := func(id string) (*retainedDecision, error) {
		var d retainedDecision
		err := tx.QueryRowContext(ctx, "SELECT request_event_id,resolution FROM heimdall_retention.decision_identities WHERE product_id=$1 AND environment=$2 AND decision_id=$3", a.product, a.environment, id).Scan(&d.requestID, &d.state)
		if err == sql.ErrNoRows {
			return nil, nil
		}
		if err != nil {
			return nil, databaseError(ctx)
		}
		return &d, nil
	}
	plan, err := planRetainedAppend(p, read, decision)
	if err != nil || plan == nil {
		return err
	}
	inserted, err := a.writePrepared(ctx, tx, p, false)
	if err != nil {
		return err
	}
	if !inserted {
		return contract.ErrAuditUnavailable
	}
	return a.finalizeRetainedAppend(ctx, tx, p, plan)
}

// planRetainedAppend treats an exact existing receipt as a no-op. The read
// functions must verify history in the same locked transaction as the append.
func planRetainedAppend(p *preparedAudit, read func(string) (*RetainedEventInspection, error), decision func(string) (*retainedDecision, error)) (*retainedAppendPlan, error) {
	existing, err := read(p.receipt.EventID)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		if existing.Identity.Digest != p.receipt.PayloadDigest || existing.Identity.RecordedAt != p.receipt.RecordedAt {
			return nil, contract.ErrConflict
		}
		return nil, nil
	}
	plan := &retainedAppendPlan{resolution: "ordinary", ids: []string{p.receipt.EventID}}
	if tenant, ok := p.snapshot["tenantId"].(string); ok {
		plan.tenant = &tenant
	}
	eventType := p.snapshot["eventType"]
	if (eventType == "heimdall.authorization.completed" && p.snapshot["outcome"] == "outcome_unknown") ||
		(eventType == "heimdall.recovery.completed" && p.snapshot["action"] == "authorization.recover") {
		return nil, contract.ErrInvalidArgument
	}
	if eventType != "heimdall.authorization.requested" && eventType != "heimdall.authorization.completed" {
		return plan, nil
	}
	d, err := decision(p.snapshot["decisionId"].(string))
	if err != nil {
		return nil, err
	}
	if eventType == "heimdall.authorization.requested" {
		if d != nil {
			return nil, contract.ErrConflict
		}
		plan.resolution = "pending"
		return plan, nil
	}
	if d == nil {
		return nil, contract.ErrAuditUnavailable
	}
	if d.state != "pending" {
		return nil, contract.ErrConflict
	}
	original, err := read(d.requestID)
	if err != nil {
		return nil, err
	}
	if original == nil || original.State != "live" || !sameText(original.Identity.TenantID, plan.tenant) {
		return nil, contract.ErrAuditUnavailable
	}
	plan.resolution = "completed"
	plan.ids = []string{d.requestID, p.receipt.EventID}
	return plan, nil
}

func (a *Audit) finalizeRetainedAppend(ctx context.Context, tx *sql.Tx, p *preparedAudit, plan *retainedAppendPlan) error {
	if err := a.finalizeCapacityEvent(ctx, tx, p.snapshot, true); err != nil {
		return err
	}
	_, err := a.retainIdentityGroupTx(ctx, tx, plan.tenant, plan.resolution, plan.ids)
	return err
}

func (a *Audit) lockRetainedCapacity(ctx context.Context, tx *sql.Tx) error {
	gate := lockRuntimeCapacity
	if a.retainedRuntime {
		gate = lockRetainedRuntime
	}
	if e := gate(ctx, tx); e != nil {
		return e
	}
	var initialized bool
	if e := tx.QueryRowContext(ctx, "SELECT singleton FROM heimdall_retention.capacity WHERE singleton FOR UPDATE").Scan(&initialized); e != nil {
		if e == sql.ErrNoRows {
			return contract.ErrAuditUnavailable
		}
		return databaseError(ctx)
	}
	return nil
}
func (a *Audit) readRetainedTx(ctx context.Context, tx *sql.Tx, id string) (*RetainedEventInspection, error) {
	var row retainedRow
	var identity, payload []byte
	if e := tx.QueryRowContext(ctx, a.retainedHistorySQL(eligibilityReadSQL), a.retainedHistoryArgs(id)...).Scan(&row.Ready, &row.Present, &row.Live, &row.Markers, &row.Tenant, &identity, &payload, &row.Valid); e != nil {
		return nil, databaseError(ctx)
	}
	row.Identity, row.Payload = identity, payload
	return a.decodeRetainedRow(row, nil, id, false)
}
