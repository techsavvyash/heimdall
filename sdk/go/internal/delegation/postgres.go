package delegation

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type PostgresStore struct {
	db *sql.DB
}

func NewPostgresStore(db *sql.DB) *PostgresStore {
	return &PostgresStore{db: db}
}

type postgresSnapshot struct {
	tx    *sql.Tx
	scope Scope
}

func (p postgresSnapshot) prefix() []any {
	return []any{p.scope.ProductID, p.scope.Environment, p.scope.WorkspaceID}
}

func (p postgresSnapshot) read(ctx context.Context, kind, id string, record StateRecord) (bool, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return false, err
	}
	const query = `SELECT body FROM heimdall_delegation.records
		WHERE product_id=$1 AND environment=$2 AND workspace_id=$3 AND kind=$4 AND id=$5`
	var body []byte
	err := p.tx.QueryRowContext(ctx, query, append(p.prefix(), kind, id)...).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, databaseError(ctx)
	}
	if err := decodeState(body, kind, id, record); err != nil {
		return false, err
	}
	return true, nil
}

func (p postgresSnapshot) Grant(ctx context.Context, id string) (*GrantRecord, error) {
	record := &GrantRecord{}
	if exists, err := p.read(ctx, "grant", id, record); !exists || err != nil {
		return nil, err
	}
	return record, nil
}

func (p postgresSnapshot) Instruction(ctx context.Context, id string) (*InstructionRecord, error) {
	record := &InstructionRecord{}
	if exists, err := p.read(ctx, "instruction", id, record); !exists || err != nil {
		return nil, err
	}
	return record, nil
}

func (p postgresSnapshot) Execution(ctx context.Context, id string) (*ExecutionRecord, error) {
	record := &ExecutionRecord{}
	if exists, err := p.read(ctx, "execution", id, record); !exists || err != nil {
		return nil, err
	}
	return record, nil
}

func (p postgresSnapshot) Put(ctx context.Context, record StateRecord, previousRevision int64) error {
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	h := record.header()
	body, err := json.Marshal(record)
	if err != nil {
		return contract.ErrUnavailable
	}
	const insert = `INSERT INTO heimdall_delegation.records
		(product_id, environment, workspace_id, kind, id, revision, body)
		VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT DO NOTHING`
	const update = `UPDATE heimdall_delegation.records SET revision=$6, body=$7::jsonb
		WHERE product_id=$1 AND environment=$2 AND workspace_id=$3 AND kind='grant' AND kind=$4 AND id=$5 AND revision=$8`
	query := insert
	args := append(p.prefix(), h.Kind, h.ID, h.Revision, string(body))
	if previousRevision != 0 {
		query = update
		args = append(args, previousRevision)
	}
	result, err := p.tx.ExecContext(ctx, query, args...)
	if err != nil {
		return databaseError(ctx)
	}
	count, err := result.RowsAffected()
	if err != nil {
		return databaseError(ctx)
	}
	if count != 1 {
		return contract.ErrConflict
	}
	return nil
}

func databaseError(ctx context.Context) error {
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	return contract.ErrUnavailable
}

func prepare(ctx context.Context, tx *sql.Tx) error {
	const timeouts = "SET LOCAL synchronous_commit='on'; SET LOCAL lock_timeout='4s'; " +
		"SET LOCAL statement_timeout='4s'; SET LOCAL idle_in_transaction_session_timeout='5s'"
	if _, err := tx.ExecContext(ctx, timeouts); err != nil {
		return databaseError(ctx)
	}
	const readiness = `SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
		AND reader_version = 1 AND writer_version = 1
		FROM heimdall_delegation.schema_metadata WHERE singleton`
	var ready bool
	if err := tx.QueryRowContext(ctx, readiness).Scan(&ready); err != nil || !ready {
		return databaseError(ctx)
	}
	return nil
}

func (p *PostgresStore) Read(ctx context.Context, scope Scope, action func(context.Context, Snapshot) error) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	tx, err := p.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return databaseError(ctx)
	}
	defer tx.Rollback()
	if err := prepare(ctx, tx); err != nil {
		return err
	}
	if err := action(ctx, postgresSnapshot{tx: tx, scope: scope}); err != nil {
		return err
	}
	return contract.CheckCancellation(ctx)
}

func (p *PostgresStore) Write(ctx context.Context, scope Scope, operationID string, digest string,
	action func(context.Context, WriteSnapshot) (OperationReceipt, error)) (OperationReceipt, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return OperationReceipt{}, err
	}
	tx, err := p.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return OperationReceipt{}, databaseError(ctx)
	}
	defer tx.Rollback()
	if err := prepare(ctx, tx); err != nil {
		return OperationReceipt{}, err
	}
	const lockQuery = "SELECT pg_advisory_xact_lock(hashtextextended($1, 74162403))"
	if _, err := tx.ExecContext(ctx, lockQuery, scope.ProductID+"/"+scope.Environment+"/"+scope.WorkspaceID); err != nil {
		return OperationReceipt{}, databaseError(ctx)
	}
	snapshot := postgresSnapshot{tx: tx, scope: scope}
	key := append(snapshot.prefix(), operationID)
	if prior, exists, err := priorReceipt(ctx, tx, key, digest); exists || err != nil {
		return prior, err
	}
	result, err := action(ctx, snapshot)
	if err != nil {
		return OperationReceipt{}, err
	}
	const insert = `INSERT INTO heimdall_delegation.operation_receipts
		(product_id, environment, workspace_id, operation_id, digest, kind, id, revision)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`
	if _, err := tx.ExecContext(ctx, insert, append(key, digest, result.Kind, result.ID, result.Revision)...); err != nil {
		return OperationReceipt{}, databaseError(ctx)
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return OperationReceipt{}, err
	}
	if err := tx.Commit(); err != nil {
		return OperationReceipt{}, contract.NewError(contract.OutcomeUnknown, operationID)
	}
	return result, nil
}

func priorReceipt(ctx context.Context, tx *sql.Tx, key []any, digest string) (OperationReceipt, bool, error) {
	const query = `SELECT digest, kind, id, revision FROM heimdall_delegation.operation_receipts
		WHERE product_id=$1 AND environment=$2 AND workspace_id=$3 AND operation_id=$4`
	var priorDigest string
	var prior OperationReceipt
	err := tx.QueryRowContext(ctx, query, key...).Scan(&priorDigest, &prior.Kind, &prior.ID, &prior.Revision)
	if errors.Is(err, sql.ErrNoRows) {
		return OperationReceipt{}, false, nil
	}
	if err != nil {
		return OperationReceipt{}, false, databaseError(ctx)
	}
	if priorDigest != digest {
		return OperationReceipt{}, false, contract.ErrConflict
	}
	if (prior.Kind != "grant" && prior.Kind != "instruction" && prior.Kind != "execution") ||
		!identifier(prior.ID, 128) || !positive(prior.Revision) {
		return OperationReceipt{}, false, contract.ErrUnavailable
	}
	return prior, true, contract.CheckCancellation(ctx)
}
