package main

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	h "github.com/techsavvyash/heimdall/sdk/go"
)

func (w *worker) productRequest(ctx context.Context, q request, actor *h.Principal) (record, error) {
	workspace := q.Workspace
	if w.fixedWorkspace != "" {
		if workspace != "" && workspace != w.fixedWorkspace {
			return nil, h.ErrForbidden
		}
		workspace = w.fixedWorkspace
	}
	tenant := w.app.Tenant(workspace)
	var value string
	var err error
	field := "value"
	switch q.Op {
	case "product.read":
		action, query := "invoice.read", "SELECT total_cents::text FROM ledger.invoices WHERE workspace_id=$1 AND invoice_id=$2"
		if w.product == "support" {
			action, query = "ticket.read", "SELECT summary FROM support.tickets WHERE workspace_id=$1 AND ticket_id=$2"
		}
		if err := tenant.Require(ctx, actor, action); err != nil {
			return nil, err
		}
		err = w.db.QueryRowContext(ctx, query, workspace, q.Target).Scan(&value)
	case "product.save":
		if w.product != "ledger" {
			return nil, h.ErrInvalidArgument
		}
		if err := tenant.Require(ctx, actor, "invoice.approve"); err != nil {
			return nil, err
		}
		if target := settings(ctx).WriteGate; target != "" {
			if err := waitAtGate(ctx, http.DefaultTransport, target); err != nil {
				return nil, err
			}
		}
		field = "receipt"
		err = w.db.QueryRowContext(ctx, `WITH changed AS (
   UPDATE ledger.invoices SET version=version+1 WHERE workspace_id=$1 AND invoice_id=$2 RETURNING workspace_id,invoice_id
  ) INSERT INTO ledger.jobs SELECT workspace_id,invoice_id,$3 FROM changed RETURNING operation_id`, workspace, q.Target, q.Key).Scan(&value)
	default:
		return nil, h.ErrInvalidArgument
	}
	if errors.Is(err, sql.ErrNoRows) {
		return nil, h.ErrNotFound
	}
	return record{field: value}, err
}
