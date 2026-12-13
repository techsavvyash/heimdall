package sessionsv06

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type projection struct {
	Binding json.RawMessage `json:"binding"`
	Version int             `json:"version"`
	Op      string          `json:"op"`
	ClientLimits
	WorkspaceID         string         `json:"workspaceId,omitempty"`
	Rule                *WorkspaceRule `json:"rule,omitempty"`
	ExpectedAccessUntil int64          `json:"expectedAccessUntil,omitempty"`
	ExpectedRevision    int64          `json:"expectedRevision,omitempty"`
	Activity            bool           `json:"activity,omitempty"`
	Envelope            string         `json:"envelope,omitempty"`
	AuthenticatedAt     int64          `json:"authenticatedAt,omitempty"`
	DeviceLabel         string         `json:"deviceLabel,omitempty"`
	Actor               string         `json:"actor,omitempty"`
	Selector            string         `json:"selector,omitempty"`
	Target              string         `json:"target,omitempty"`
	OperationID         string         `json:"operationId,omitempty"`
	Admin               bool           `json:"admin,omitempty"`
	Limit               int            `json:"limit,omitempty"`
	AfterTime           int64          `json:"afterTime"`
	AfterID             string         `json:"afterId"`
}

func applySession(ctx context.Context, db *sql.DB, p projection) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	storageError := func() error {
		if err := contract.CheckCancellation(ctx); err != nil {
			return err
		}
		return contract.ErrUnavailable
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	p.Version = 1
	encoded, err := json.Marshal(p)
	if err != nil {
		return nil, contract.ErrInvalidArgument
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, storageError()
	}
	defer tx.Rollback()
	const timeouts = "SET LOCAL synchronous_commit = 'on'; SET LOCAL lock_timeout = '4s'; " +
		"SET LOCAL statement_timeout = '4s'; SET LOCAL idle_in_transaction_session_timeout = '5s'"
	if _, err := tx.ExecContext(ctx, timeouts); err != nil {
		return nil, storageError()
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	var raw []byte
	if err := tx.QueryRowContext(ctx, "SELECT heimdall_bindings.apply_session($1::jsonb)", string(encoded)).Scan(&raw); err != nil {
		return nil, storageError()
	}
	var result struct {
		Code json.RawMessage `json:"code"`
	}
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) || json.Unmarshal(raw, &result) != nil {
		return nil, contract.ErrUnavailable
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	if p.Op != "owns" {
		if err := tx.Commit(); err != nil {
			return nil, contract.NewError(contract.OutcomeUnknown, p.OperationID)
		}
	}
	// Denials can consume a one-time proof or persist an expiry barrier.
	if result.Code == nil {
		return raw, nil
	}
	var code contract.Code
	if json.Unmarshal(result.Code, &code) != nil {
		return nil, contract.ErrUnavailable
	}
	switch code {
	case "reauth_required":
		return nil, ReauthenticationRequired{}
	case contract.Unauthenticated, contract.Forbidden, contract.Conflict, contract.Unavailable,
		contract.AuditUnavailable, contract.InvalidArgument:
		return nil, contract.NewError(code, "")
	default:
		return nil, contract.ErrUnavailable
	}
}
