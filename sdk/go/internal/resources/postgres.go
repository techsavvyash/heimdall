package resources

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/lib/pq"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type PostgresStore struct{ db *sql.DB }

func NewStore(db *sql.DB) (*PostgresStore, error) {
	if db == nil {
		return nil, contract.ErrInvalidArgument
	}
	return &PostgresStore{db: db}, nil
}

func scopeKeys(scope Scope) []any { return []any{scope.ProductID, scope.Environment} }

func resourceKeys(scope Scope, ref Incarnation) []any {
	return append(scopeKeys(scope), ref.WorkspaceID, ref.Type, ref.ID, ref.Incarnation)
}

func databaseError(ctx context.Context, err error) error {
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return cancelled
	}
	var pqError *pq.Error
	if errors.As(err, &pqError) && pqError.Code == "23505" {
		return contract.ErrConflict
	}
	return contract.ErrUnavailable
}

func (s *PostgresStore) read(ctx context.Context, statement string, args []any, fields ...any) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var ready bool
	if err := s.db.QueryRowContext(ctx, statement, args...).Scan(append([]any{&ready}, fields...)...); err != nil {
		return databaseError(ctx, err)
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	if !ready {
		return contract.ErrUnavailable
	}
	return nil
}

func (s *PostgresStore) ready(ctx context.Context) error {
	return s.read(ctx, "SELECT heimdall_resources.ready()", nil)
}

func (s *PostgresStore) gate(ctx context.Context, scope Scope, workspace string) (*gate, error) {
	var storedWorkspace, lifecycle, stamp sql.NullString
	var blocked sql.NullBool
	err := s.read(ctx, `SELECT heimdall_resources.ready(),w.workspace_id,w.lifecycle,w.mutation_blocked,w.revision::text
        FROM (SELECT 1) AS seed LEFT JOIN heimdall_managed.workspaces AS w
        ON (w.product_id,w.environment,w.workspace_id)=($1,$2,$3)`,
		append(scopeKeys(scope), workspace), &storedWorkspace, &lifecycle, &blocked, &stamp)
	if err != nil {
		return nil, err
	}
	if !storedWorkspace.Valid && !lifecycle.Valid && !blocked.Valid && !stamp.Valid {
		return nil, nil
	}
	if storedWorkspace.String != workspace || !lifecycle.Valid || !blocked.Valid || !stamp.Valid || !revision(stamp.String) {
		return nil, contract.ErrUnavailable
	}
	switch lifecycle.String {
	case "active", "pending", "suspended", "tombstoned":
		return &gate{lifecycle: lifecycle.String, revision: stamp.String, blocked: blocked.Bool}, nil
	default:
		return nil, contract.ErrUnavailable
	}
}

func (s *PostgresStore) incarnation(ctx context.Context, scope Scope, ref Incarnation) (*incarnationRow, error) {
	var pin, creator sql.NullString
	var retired sql.NullBool
	err := s.read(ctx, `SELECT heimdall_resources.ready(),r.pin,r.creator,r.retired
        FROM (SELECT 1) AS seed LEFT JOIN heimdall_resources.incarnations AS r
        ON (r.product_id,r.environment,r.workspace_id,r.resource_type,r.resource_id,r.incarnation)=($1,$2,$3,$4,$5,$6)`,
		resourceKeys(scope, ref), &pin, &creator, &retired)
	if err != nil {
		return nil, err
	}
	if !pin.Valid && !creator.Valid && !retired.Valid {
		return nil, nil
	}
	if !digestPattern.MatchString(pin.String) || !retired.Valid || (creator.Valid && !canonicalUser(creator.String)) {
		return nil, contract.ErrUnavailable
	}
	return &incarnationRow{pin: pin.String, creator: creator.String, retired: retired.Bool}, nil
}

func (s *PostgresStore) businessID(ctx context.Context, scope Scope, workspace, kind, incarnation string) (string, error) {
	var id sql.NullString
	err := s.read(ctx, `SELECT heimdall_resources.ready(),r.resource_id
        FROM (SELECT 1) AS seed LEFT JOIN heimdall_resources.incarnations AS r
        ON (r.product_id,r.environment,r.workspace_id,r.resource_type,r.incarnation)=($1,$2,$3,$4,$5)
           AND NOT r.retired`,
		append(scopeKeys(scope), workspace, kind, incarnation), &id)
	if err != nil || !id.Valid {
		return "", err
	}
	if !token(id.String, 128) {
		return "", contract.ErrUnavailable
	}
	return id.String, nil
}

func (s *PostgresStore) assignment(ctx context.Context, scope Scope, ref Incarnation, relation, subject string) (*assignmentRow, error) {
	var edgeSubject, expiresAt sql.NullString
	err := s.read(ctx, `SELECT heimdall_resources.ready(),a.edge_subject,a.expires_at::text
        FROM (SELECT 1) AS seed LEFT JOIN heimdall_resources.assignments AS a
        ON (a.product_id,a.environment,a.workspace_id,a.resource_type,a.resource_id,a.incarnation,a.relation,a.edge_subject)
           =($1,$2,$3,$4,$5,$6,$7,$8)`,
		append(resourceKeys(scope, ref), relation, subject), &edgeSubject, &expiresAt)
	if err != nil {
		return nil, err
	}
	if !edgeSubject.Valid && !expiresAt.Valid {
		return nil, nil
	}
	if !edgeSubject.Valid || edgeSubject.String != subject {
		return nil, contract.ErrUnavailable
	}
	result := &assignmentRow{}
	if expiresAt.Valid {
		number, err := strconv.ParseInt(expiresAt.String, 10, 64)
		if err != nil || !timestamp(number) || strconv.FormatInt(number, 10) != expiresAt.String {
			return nil, contract.ErrUnavailable
		}
		result.expiresAt = &number
	}
	return result, nil
}

type operationRow struct {
	ProductID      string  `json:"product_id"`
	Environment    string  `json:"environment"`
	WorkspaceID    string  `json:"workspace_id"`
	OperationID    string  `json:"operation_id"`
	RequestDigest  string  `json:"request_digest"`
	GateRevision   string  `json:"gate_revision"`
	State          string  `json:"state"`
	Command        Command `json:"command"`
	RecoveryDigest *string `json:"recovery_digest"`
}

func decodeOperation(raw []byte, scope Scope, id string) (*operation, error) {
	var row operationRow
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(&row); err != nil {
		return nil, contract.ErrUnavailable
	}
	if row.ProductID != scope.ProductID || row.Environment != scope.Environment ||
		row.WorkspaceID != row.Command.Resource.WorkspaceID || !token(row.WorkspaceID, 128) ||
		row.OperationID != id || !digestPattern.MatchString(id) || !digestPattern.MatchString(row.RequestDigest) ||
		!revision(row.GateRevision) || (row.RecoveryDigest != nil && !digestPattern.MatchString(*row.RecoveryDigest)) {
		return nil, contract.ErrUnavailable
	}
	switch row.State {
	case "dispatching", "confirmed", "completed":
		return &operation{
			operationID: id, requestDigest: row.RequestDigest, gateRevision: row.GateRevision,
			state: row.State, command: row.Command,
		}, nil
	default:
		return nil, contract.ErrUnavailable
	}
}

func (s *PostgresStore) find(ctx context.Context, scope Scope, id, workspace string) (*operation, error) {
	var raw []byte
	err := s.read(ctx, `SELECT heimdall_resources.ready(),
        CASE WHEN o.operation_id IS NOT NULL THEN to_jsonb(o) || jsonb_build_object('gate_revision',o.gate_revision::text) END
        FROM (SELECT 1) AS seed LEFT JOIN heimdall_resources.operations AS o
        ON (o.product_id,o.environment,o.operation_id)=($1,$2,$3)
           AND ($4::text='' OR o.workspace_id=$4)`,
		append(scopeKeys(scope), id, workspace), &raw)
	if err != nil || raw == nil {
		return nil, err
	}
	return decodeOperation(raw, scope, id)
}

func (s *PostgresStore) transaction(ctx context.Context, change func(context.Context, *sql.Tx) error) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return databaseError(ctx, err)
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, "SET LOCAL synchronous_commit='on'; SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'")
	if err != nil {
		return databaseError(ctx, err)
	}
	if err := change(ctx, tx); err != nil {
		return err
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return contract.ErrOutcomeUnknown
	}
	return nil
}

func (s *PostgresStore) reserve(
	ctx context.Context, scope Scope, workspaceRevision, id, digest string, command Command,
) (bool, *operation, error) {
	data, err := json.Marshal(command)
	if err != nil {
		return false, nil, contract.ErrUnavailable
	}
	var claimed bool
	var operation *operation
	err = s.transaction(ctx, func(ctx context.Context, tx *sql.Tx) error {
		var raw []byte
		err := tx.QueryRowContext(ctx, "SELECT claimed,receipt FROM heimdall_resources.reserve($1,$2,$3,$4,$5,$6,$7::jsonb)",
			append(scopeKeys(scope), command.Resource.WorkspaceID, workspaceRevision, id, digest, string(data))...,
		).Scan(&claimed, &raw)
		if err != nil {
			return databaseError(ctx, err)
		}
		operation, err = decodeOperation(raw, scope, id)
		return err
	})
	return claimed, operation, err
}

func (s *PostgresStore) confirm(ctx context.Context, scope Scope, operation *operation, proof *string) error {
	return s.transition(ctx, scope, operation, "SELECT heimdall_resources.confirm($1,$2,$3,$4,$5,$6)", proof)
}

func (s *PostgresStore) complete(ctx context.Context, scope Scope, operation *operation) error {
	return s.transition(ctx, scope, operation, "SELECT heimdall_resources.complete($1,$2,$3,$4,$5)")
}

func (s *PostgresStore) transition(ctx context.Context, scope Scope, operation *operation, statement string, params ...any) error {
	if !token(operation.command.Resource.WorkspaceID, 128) || !revision(operation.gateRevision) ||
		!digestPattern.MatchString(operation.operationID) {
		return contract.ErrUnavailable
	}
	args := append(scopeKeys(scope), operation.command.Resource.WorkspaceID, operation.gateRevision, operation.operationID)
	args = append(args, params...)
	return s.transaction(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, statement, args...); err != nil {
			return databaseError(ctx, err)
		}
		return nil
	})
}
