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

func (p postgresSnapshot) apply(ctx context.Context, record StateRecord, previousRevision int64) error {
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

func (p *PostgresStore) shortRead(ctx context.Context, scope Scope,
	action func(postgresSnapshot) error) error {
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
	if err := action(postgresSnapshot{tx: tx, scope: scope}); err != nil {
		return err
	}
	return contract.CheckCancellation(ctx)
}

// Ready verifies the primary schema and runtime grants without writing state.
func (p *PostgresStore) Ready(ctx context.Context) error {
	return p.shortRead(ctx, Scope{}, func(snapshot postgresSnapshot) error {
		var ready bool
		if err := snapshot.tx.QueryRowContext(ctx, `SELECT has_table_privilege('heimdall_delegation.records','SELECT') AND
     has_table_privilege('heimdall_delegation.records','INSERT') AND
     has_table_privilege('heimdall_delegation.records','UPDATE') AND
     has_table_privilege('heimdall_delegation.operation_receipts','SELECT') AND
     has_table_privilege('heimdall_delegation.operation_receipts','INSERT') AS ready`).Scan(&ready); err != nil || !ready {
			return databaseError(ctx)
		}
		return nil
	})
}

func (p *PostgresStore) Read(ctx context.Context, scope Scope, action func(context.Context, Snapshot) error) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	stage := newStagedSnapshot(p, scope)
	if err := action(ctx, stage); err != nil {
		return err
	}
	return p.shortRead(ctx, scope, func(snapshot postgresSnapshot) error {
		match, err := snapshot.matches(ctx, stage.observations())
		if err != nil {
			return err
		}
		if !match {
			return contract.ErrUnavailable
		}
		return nil
	})
}

func (p *PostgresStore) Write(ctx context.Context, scope Scope, operationID string, digest string,
	action func(context.Context, WriteSnapshot) (OperationReceipt, error)) (OperationReceipt, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	key := []any{scope.ProductID, scope.Environment, scope.WorkspaceID, operationID}
	var prior OperationReceipt
	var exists bool
	if err := p.shortRead(ctx, scope, func(snapshot postgresSnapshot) error {
		var err error
		prior, exists, err = priorReceipt(ctx, snapshot.tx, key, digest)
		return err
	}); err != nil || exists {
		return prior, err
	}
	stage := newStagedSnapshot(p, scope)
	result, err := action(ctx, stage)
	if err != nil {
		return OperationReceipt{}, err
	}
	return p.commit(ctx, scope, stage, key, digest, result)
}

func (p *PostgresStore) commit(ctx context.Context, scope Scope, stage *stagedSnapshot, key []any,
	digest string, result OperationReceipt) (OperationReceipt, error) {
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
	if prior, exists, err := priorReceipt(ctx, tx, key, digest); exists || err != nil {
		return prior, err
	}
	snapshot := postgresSnapshot{tx: tx, scope: scope}
	match, err := snapshot.matches(ctx, stage.observations())
	if err != nil {
		return OperationReceipt{}, err
	}
	if !match {
		return OperationReceipt{}, contract.ErrConflict
	}
	for _, change := range stage.writes {
		if err := change.checkDeadline(); err != nil {
			return OperationReceipt{}, err
		}
		if err := snapshot.apply(ctx, change.record, change.previousRevision); err != nil {
			return OperationReceipt{}, err
		}
	}
	const insert = `INSERT INTO heimdall_delegation.operation_receipts
		(product_id, environment, workspace_id, operation_id, digest, kind, id, revision)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`
	if _, err := tx.ExecContext(ctx, insert, append(key, digest, result.Kind, result.ID, result.Revision)...); err != nil {
		return OperationReceipt{}, databaseError(ctx)
	}
	for _, change := range stage.writes {
		if err := change.checkDeadline(); err != nil {
			return OperationReceipt{}, err
		}
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return OperationReceipt{}, err
	}
	if err := tx.Commit(); err != nil {
		return OperationReceipt{}, contract.NewError(contract.OutcomeUnknown, key[3].(string))
	}
	return result, nil
}

func (p postgresSnapshot) matches(ctx context.Context, observations []observation) (bool, error) {
	encoded, err := json.Marshal(observations)
	if err != nil {
		return false, contract.ErrUnavailable
	}
	const query = `SELECT NOT EXISTS (
		SELECT 1
		FROM jsonb_to_recordset($4::jsonb) AS expected(kind text, id text, revision bigint)
		LEFT JOIN heimdall_delegation.records AS live
			ON live.product_id=$1 AND live.environment=$2 AND live.workspace_id=$3
				AND live.kind=expected.kind AND live.id=expected.id
		WHERE coalesce(live.revision, 0) <> expected.revision
	)`
	var result bool
	if err := p.tx.QueryRowContext(ctx, query, append(p.prefix(), string(encoded))...).Scan(&result); err != nil {
		return false, databaseError(ctx)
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
