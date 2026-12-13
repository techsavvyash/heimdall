package auditflow

import (
	"context"
	"errors"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func (d *Decision) commitSnapshotBatch(ctx context.Context, events []map[string]any) error {
	if len(events) == 0 {
		return nil
	}
	if err := contract.ValidateAuditSnapshotBatch(events); err != nil {
		return contract.ErrAuditUnavailable
	}
	copies := make([]map[string]any, len(events))
	expected := make([]contract.AuditReceipt, len(events))
	for i, event := range events {
		if err := d.validate(event); err != nil {
			return contract.ErrAuditUnavailable
		}
		digest, err := contract.AuditDigest(event)
		if err != nil {
			return contract.ErrAuditUnavailable
		}
		copies[i], err = snapshot(event)
		if err != nil {
			return contract.ErrAuditUnavailable
		}
		expected[i] = auditReceipt(event, digest)
	}
	receipts, err := bounded(ctx, func(ctx context.Context) ([]contract.AuditReceipt, error) {
		return d.appendBatch(ctx, copies)
	})
	if err != nil || len(receipts) != len(expected) {
		return contract.ErrAuditUnavailable
	}
	for i, receipt := range receipts {
		if err := contract.ValidateAuditReceipt(expected[i], receipt); err != nil {
			return err
		}
	}
	return nil
}

// finishSnapshot persists completed answers and the reason for any missing
// answers, including after cancellation. A failed receipt blocks the result.
func (d *Decision) finishSnapshot(op context.Context, requests []map[string]any, answers map[string]bool, failure error) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(op), 5*time.Second)
	defer cancel()
	var completions []map[string]any
	if d.appendBatch != nil {
		completions = make([]map[string]any, 0, len(requests))
	}
	receiptFailure := false
	for _, request := range requests {
		if contract.CheckCancellation(ctx) != nil {
			return contract.ErrAuditUnavailable
		}
		allowed, completed := answers[request["permission"].(string)]
		var cause error
		if !completed {
			if failure == nil {
				failure = contract.ErrUnavailable
			}
			cause = failure
		}
		if d.appendBatch == nil {
			if err := d.finish(request, allowed, cause); errors.Is(err, contract.ErrAuditUnavailable) {
				receiptFailure = true
			}
			continue
		}
		event, _, err := d.terminal(request, allowed, cause)
		if err != nil {
			return err
		}
		completions = append(completions, event)
	}
	if receiptFailure {
		return contract.ErrAuditUnavailable
	}
	if d.appendBatch != nil {
		if err := d.commitSnapshotBatch(ctx, completions); err != nil {
			return err
		}
	}
	return failure
}
