package rolepolicy

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const readiness = `NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'
  AND current_setting('session_replication_role') IN ('origin','local')
  AND EXISTS (SELECT 1 FROM heimdall_rolepolicy.schema_metadata WHERE singleton AND reader_version=1 AND writer_version=1)
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid=to_regclass('heimdall_managed.workspaces') AND tgname='rolepolicy_workspace_guard'
      AND tgenabled IN ('O','A') AND tgfoid=to_regprocedure('heimdall_rolepolicy.guard_workspace()'))
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid=to_regclass('heimdall_rolepolicy.operations') AND tgname='rolepolicy_operation_guard'
      AND tgenabled IN ('O','A') AND tgfoid=to_regprocedure('heimdall_rolepolicy.guard_operation()'))`

var revisionPattern = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)

type Postgres struct{ db *sql.DB }

func NewPostgres(db *sql.DB) (*Postgres, error) {
	if db == nil {
		return nil, contract.ErrInvalidArgument
	}
	return &Postgres{db: db}, nil
}

func scopeArgs(scope Scope) []any {
	return []any{scope.ProductID, scope.Environment, scope.WorkspaceID}
}
func dbFailure(ctx context.Context, err error) error {
	var domain *contract.Error
	if errors.As(err, &domain) {
		return err
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	type sqlState interface{ SQLState() string }
	var state sqlState
	if errors.As(err, &state) && state.SQLState() == "23505" {
		return contract.ErrConflict
	}
	return contract.ErrUnavailable
}
func dbContext(ctx context.Context, scope Scope) (context.Context, context.CancelFunc, error) {
	if ctx == nil || !validScope(scope) {
		return nil, nil, contract.ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, nil, err
	}
	bounded, cancel := context.WithTimeout(ctx, 5*time.Second)
	return bounded, cancel, nil
}
func (p *Postgres) Load(ctx context.Context, scope Scope) (Snapshot, error) {
	return p.load(ctx, scope, false)
}

func (p *Postgres) LoadMaintenance(ctx context.Context, scope Scope) (Snapshot, error) {
	return p.load(ctx, scope, true)
}

func (p *Postgres) load(ctx context.Context, scope Scope, maintenance bool) (Snapshot, error) {
	ctx, cancel, err := dbContext(ctx, scope)
	if err != nil {
		return Snapshot{}, err
	}
	defer cancel()
	var ready bool
	var lifecycle, revision sql.NullString
	var blocked sql.NullBool
	var bindingJSON, stateJSON []byte
	err = p.db.QueryRowContext(ctx,
		`SELECT `+readiness+`,w.lifecycle,w.revision::text,w.mutation_blocked,p.binding,p.body
		  FROM (SELECT 1) seed
		  LEFT JOIN heimdall_managed.workspaces w ON (w.product_id,w.environment,w.workspace_id)=($1,$2,$3)
		  LEFT JOIN heimdall_rolepolicy.policies p ON (p.product_id,p.environment,p.workspace_id)=(w.product_id,w.environment,w.workspace_id)`,
		scopeArgs(scope)...).Scan(&ready, &lifecycle, &revision, &blocked, &bindingJSON, &stateJSON)
	if err != nil {
		return Snapshot{}, dbFailure(ctx, err)
	}
	if !ready {
		return Snapshot{}, contract.ErrUnavailable
	}
	if !lifecycle.Valid {
		return Snapshot{}, contract.ErrNotFound
	}
	if (lifecycle.String != "active" && !(maintenance && lifecycle.String == "suspended")) || !revision.Valid || !revisionPattern.MatchString(revision.String) ||
		!blocked.Valid || (bindingJSON == nil) != (stateJSON == nil) {
		return Snapshot{}, contract.ErrUnavailable
	}
	snapshot := Snapshot{WorkspaceRevision: revision.String, Blocked: blocked.Bool}
	if bindingJSON != nil {
		var binding Binding
		var state State
		if json.Unmarshal(bindingJSON, &binding) != nil || !validBinding(binding) ||
			json.Unmarshal(stateJSON, &state) != nil || !validState(&state) {
			return Snapshot{}, contract.ErrUnavailable
		}
		snapshot.Binding, snapshot.State = &binding, &state
	}
	return snapshot, nil
}

func (p *Postgres) Ready(ctx context.Context, scope Scope, binding Binding) error {
	if !validBinding(binding) {
		return contract.ErrInvalidArgument
	}
	snap, err := p.Load(ctx, scope)
	if err != nil {
		return err
	}
	if snap.Blocked {
		return contract.ErrUnavailable
	}
	return requirePinned(snap, binding)
}

func requirePinned(snap Snapshot, binding Binding) error {
	if snap.Binding == nil || *snap.Binding != binding || snap.State == nil {
		return contract.ErrUnavailable
	}
	return nil
}

func (p *Postgres) RequireBinding(ctx context.Context, scope Scope, binding Binding, revision string) error {
	if !validBinding(binding) || !revisionPattern.MatchString(revision) {
		return contract.ErrInvalidArgument
	}
	snap, err := p.LoadMaintenance(ctx, scope)
	if err != nil {
		return err
	}
	if err := requirePinned(snap, binding); err != nil {
		return err
	}
	// The operation's own lifecycle/gate rules still apply. Check its CAS snapshot.
	if snap.WorkspaceRevision != revision {
		return contract.ErrConflict
	}
	return nil
}

func (p *Postgres) Find(ctx context.Context, scope Scope, id string) (*JournalEntry, error) {
	if !digestPattern.MatchString(id) {
		return nil, contract.ErrInvalidArgument
	}
	ctx, cancel, err := dbContext(ctx, scope)
	if err != nil {
		return nil, err
	}
	defer cancel()
	var ready bool
	var bodyJSON, receiptJSON []byte
	err = p.db.QueryRowContext(ctx,
		`SELECT `+readiness+`,o.body,o.receipt FROM (SELECT 1) seed
		 LEFT JOIN heimdall_rolepolicy.operations o ON (o.product_id,o.environment,o.workspace_id,o.operation_id)=($1,$2,$3,$4)`,
		append(scopeArgs(scope), id)...).Scan(&ready, &bodyJSON, &receiptJSON)
	if err != nil {
		return nil, dbFailure(ctx, err)
	}
	if !ready {
		return nil, contract.ErrUnavailable
	}
	if bodyJSON == nil {
		return nil, nil
	}
	var operation Operation
	if json.Unmarshal(bodyJSON, &operation) != nil || operation.ID != id || !digestPattern.MatchString(operation.Digest) ||
		!digestPattern.MatchString(operation.ActorHash) || !validBinding(operation.Binding) || !validState(&operation.Next) ||
		(operation.Action == Migrate && (operation.PreviousBinding == nil || !validBinding(*operation.PreviousBinding))) ||
		(operation.Action != Migrate && operation.PreviousBinding != nil) ||
		operation.BaseRevision != operation.Next.Revision-1 || operation.Changes == nil || len(operation.Changes) > 100 {
		return nil, contract.ErrUnavailable
	}
	entry := &JournalEntry{Operation: operation}
	if receiptJSON != nil {
		receipt, err := decodeReceipt(operation, receiptJSON)
		if err != nil {
			return nil, err
		}
		entry.Receipt = &receipt
	}
	return entry, nil
}
func decodeReceipt(operation Operation, raw []byte) (Receipt, error) {
	var receipt Receipt
	if json.Unmarshal(raw, &receipt) != nil || receipt.OperationID != operation.ID ||
		(receipt.Status != "confirmed" && receipt.Status != "failed") ||
		(receipt.Status == "confirmed" && receipt.Revision != operation.Next.Revision) ||
		(receipt.Status == "failed" && receipt.Revision != operation.BaseRevision) {
		return Receipt{}, contract.ErrUnavailable
	}
	return receipt, nil
}
func single(result sql.Result, err error, rejected error) error {
	if err != nil {
		return err
	}
	rows, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if rows != 1 {
		return rejected
	}
	return nil
}
func (p *Postgres) transaction(ctx context.Context, id string, action func(*sql.Tx) error) error {
	tx, err := p.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return dbFailure(ctx, err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "SET LOCAL synchronous_commit='on'"); err != nil {
		return dbFailure(ctx, err)
	}
	if err := action(tx); err != nil {
		return dbFailure(ctx, err)
	}
	if err := tx.Commit(); err != nil {
		return contract.NewError(contract.OutcomeUnknown, id)
	}
	return nil
}
func (p *Postgres) Begin(ctx context.Context, scope Scope, workspaceRevision string, operation Operation) error {
	ctx, cancel, err := dbContext(ctx, scope)
	if err != nil {
		return err
	}
	defer cancel()
	if !revisionPattern.MatchString(workspaceRevision) {
		return contract.ErrInvalidArgument
	}
	keys := scopeArgs(scope)
	bodyJSON, _ := json.Marshal(operation)
	bindingJSON, _ := json.Marshal(operation.originalBinding())
	return p.transaction(ctx, operation.ID, func(tx *sql.Tx) error {
		result, err := tx.ExecContext(ctx,
			`UPDATE heimdall_managed.workspaces SET mutation_blocked=true
			 WHERE (product_id,environment,workspace_id)=($1,$2,$3)
			  AND (lifecycle='active' OR ($5::boolean AND lifecycle='suspended'))
			  AND NOT mutation_blocked AND revision=$4::bigint AND `+readiness,
			append(keys, workspaceRevision, operation.Action == Initialize || operation.Action == Migrate)...)
		if err := single(result, err, contract.ErrConflict); err != nil {
			return err
		}
		result, err = tx.ExecContext(ctx,
			`INSERT INTO heimdall_rolepolicy.operations (product_id,environment,workspace_id,operation_id,body)
			  SELECT $1,$2,$3,$4,$5::jsonb WHERE
			  ($6::bigint=0 AND NOT EXISTS (SELECT 1 FROM heimdall_rolepolicy.policies WHERE
			     (product_id,environment,workspace_id)=($1,$2,$3))) OR
			  EXISTS (SELECT 1 FROM heimdall_rolepolicy.policies WHERE
			     (product_id,environment,workspace_id)=($1,$2,$3) AND revision=$6::bigint AND binding=$7::jsonb)`,
			append(keys, operation.ID, string(bodyJSON), operation.BaseRevision, string(bindingJSON))...)
		return single(result, err, contract.ErrConflict)
	})
}
func (p *Postgres) Finish(ctx context.Context, scope Scope, operation Operation, status string) (Receipt, error) {
	ctx, cancel, err := dbContext(ctx, scope)
	if err != nil {
		return Receipt{}, err
	}
	defer cancel()
	if status != "failed" && status != "confirmed" {
		return Receipt{}, contract.ErrInvalidArgument
	}
	revision := operation.BaseRevision
	if status == "confirmed" {
		revision = operation.Next.Revision
	}
	receipt := Receipt{OperationID: operation.ID, Status: status, Revision: revision, RoleID: operation.RoleID}
	keys := scopeArgs(scope)
	bodyJSON, _ := json.Marshal(operation)
	err = p.transaction(ctx, operation.ID, func(tx *sql.Tx) error {
		var blocked bool
		if err := tx.QueryRowContext(ctx,
			`SELECT mutation_blocked FROM heimdall_managed.workspaces
			 WHERE (product_id,environment,workspace_id)=($1,$2,$3) AND lifecycle IN ('active','suspended')
			 AND `+readiness+` FOR UPDATE`, keys...).Scan(&blocked); err != nil {
			return err
		}
		var saved []byte
		if err := tx.QueryRowContext(ctx,
			`SELECT receipt FROM heimdall_rolepolicy.operations
			 WHERE (product_id,environment,workspace_id,operation_id)=($1,$2,$3,$4) AND body=$5::jsonb`,
			append(keys, operation.ID, string(bodyJSON))...).Scan(&saved); err != nil {
			return err
		}
		if saved != nil {
			var err error
			receipt, err = decodeReceipt(operation, saved)
			return err
		}
		if !blocked {
			return contract.ErrUnavailable
		}
		if status == "confirmed" {
			bindingJSON, _ := json.Marshal(operation.Binding)
			stateJSON, _ := json.Marshal(operation.Next)
			originalJSON, _ := json.Marshal(operation.originalBinding())
			result, err := tx.ExecContext(ctx,
				`INSERT INTO heimdall_rolepolicy.policies (product_id,environment,workspace_id,binding,revision,body)
				 VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb)
				 ON CONFLICT (product_id,environment,workspace_id) DO UPDATE SET binding=EXCLUDED.binding,revision=EXCLUDED.revision,body=EXCLUDED.body
				 WHERE policies.revision=$7 AND policies.binding=$8::jsonb`,
				append(keys, string(bindingJSON), operation.Next.Revision, string(stateJSON), operation.BaseRevision, string(originalJSON))...)
			if err := single(result, err, contract.ErrUnavailable); err != nil {
				return err
			}
		}
		receiptJSON, _ := json.Marshal(receipt)
		result, err := tx.ExecContext(ctx,
			`UPDATE heimdall_rolepolicy.operations SET receipt=$5::jsonb
			 WHERE (product_id,environment,workspace_id,operation_id)=($1,$2,$3,$4) AND receipt IS NULL`,
			append(keys, operation.ID, string(receiptJSON))...)
		if err := single(result, err, contract.ErrUnavailable); err != nil {
			return err
		}
		result, err = tx.ExecContext(ctx,
			`UPDATE heimdall_managed.workspaces SET mutation_blocked=false
			 WHERE (product_id,environment,workspace_id)=($1,$2,$3) AND mutation_blocked`, keys...)
		return single(result, err, contract.ErrUnavailable)
	})
	if err != nil {
		return Receipt{}, err
	}
	return receipt, nil
}

// CheckReadiness verifies the independent role policy schema and gate guard.
func (p *Postgres) CheckReadiness(ctx context.Context) error {
	if ctx == nil {
		return contract.ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var ready bool
	if err := p.db.QueryRowContext(ctx, "SELECT "+readiness).Scan(&ready); err != nil {
		return dbFailure(ctx, err)
	}
	if !ready {
		return contract.ErrUnavailable
	}
	return nil
}
