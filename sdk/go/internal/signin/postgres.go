package signin

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type PostgresStore struct{ db *sql.DB }

func NewPostgresStore(db *sql.DB) (*PostgresStore, error) {
	if db == nil {
		return nil, contract.ErrInvalidArgument
	}
	return &PostgresStore{db: db}, nil
}

type sqlProjection struct {
	Version       int    `json:"version"`
	Scope         string `json:"scope"`
	Reference     string `json:"reference"`
	Browser       string `json:"browser"`
	Command       string `json:"op"`
	NextReference string `json:"nextReference,omitempty"`
	Step          Step   `json:"step,omitempty"`
	ExpiresAt     int64  `json:"expiresAt,omitempty"`
	Sealed        string `json:"sealed,omitempty"`
}

func storageFailure(ctx context.Context) error {
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	return contract.ErrUnavailable
}

func (p *PostgresStore) apply(ctx context.Context, key FlowKey, fields sqlProjection) (StoredStep, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	scope := key.Scope
	fields.Version = 1
	fields.Scope = digestJSON([]string{scope.ProductID, scope.Environment, scope.Issuer, scope.ClientID, scope.Audience})
	fields.Reference, fields.Browser = key.RefDigest, key.BrowserDigest
	raw, err := json.Marshal(fields)
	if err != nil {
		return StoredStep{}, contract.ErrInvalidArgument
	}
	tx, err := p.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return StoredStep{}, storageFailure(ctx)
	}
	defer tx.Rollback()
	const timeouts = "SET LOCAL synchronous_commit='on'; SET LOCAL lock_timeout='4s'; " +
		"SET LOCAL statement_timeout='4s'; SET LOCAL idle_in_transaction_session_timeout='5s'"
	if _, err = tx.ExecContext(ctx, timeouts); err != nil {
		return StoredStep{}, storageFailure(ctx)
	}
	var encoded []byte
	if err = tx.QueryRowContext(ctx, "SELECT heimdall_sign_in.apply($1::jsonb)", string(raw)).Scan(&encoded); err != nil {
		return StoredStep{}, storageFailure(ctx)
	}
	var out struct {
		StoredStep
		Code contract.Code `json:"code"`
	}
	if json.Unmarshal(encoded, &out) != nil {
		return StoredStep{}, contract.ErrUnavailable
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return StoredStep{}, err
	}
	if err := tx.Commit(); err != nil {
		return StoredStep{}, contract.ErrOutcomeUnknown
	}
	switch out.Code {
	case "":
		return out.StoredStep, nil
	case contract.InvalidArgument, contract.Unauthenticated, contract.Conflict:
		return StoredStep{}, contract.NewError(out.Code, "")
	default:
		return StoredStep{}, contract.ErrUnavailable
	}
}

func (p *PostgresStore) Start(ctx context.Context, key FlowKey, step StoredStep) error {
	_, err := p.apply(ctx, key, sqlProjection{Command: "start", Step: step.Step, ExpiresAt: step.ExpiresAt, Sealed: step.Sealed})
	return err
}

func (p *PostgresStore) Claim(ctx context.Context, key FlowKey, step Step) (StoredStep, error) {
	result, err := p.apply(ctx, key, sqlProjection{Command: "claim", Step: step})
	if err == nil && (result.Step != step || !timestamp(result.ExpiresAt) || !visible(result.Sealed, 32768)) {
		return StoredStep{}, contract.ErrUnavailable
	}
	return result, err
}

func (p *PostgresStore) Settle(ctx context.Context, key FlowKey, next *Next) error {
	request := sqlProjection{Command: "settle"}
	if next != nil {
		request.NextReference, request.Step, request.ExpiresAt, request.Sealed =
			next.Key.RefDigest, next.Step.Step, next.Step.ExpiresAt, next.Step.Sealed
	}
	_, err := p.apply(ctx, key, request)
	return err
}

func (p *PostgresStore) Cancel(ctx context.Context, key FlowKey) error {
	_, err := p.apply(ctx, key, sqlProjection{Command: "cancel"})
	return err
}
