package postgres

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// Even a revision-zero (initial) grant must retain the latest deactivation
// revision. Releasing a denial does not restore the earlier generation.
const directoryEnrollmentGeneration = `SELECT CASE
 WHEN $7::bigint=0 AND n.identity_hash IS NULL AND (d.identity_hash IS NULL OR
  (d.issuer=$3 AND d.organization_id=$4 AND d.subject=$5)) THEN COALESCE(d.revision,0)
 WHEN d.revision=$7::bigint AND d.issuer=$3 AND d.organization_id=$4 AND d.subject=$5
  AND d.completed AND NOT d.reactivation_released AND n.reason='inactive'
  AND n.observed_at<d.reactivation_started_at THEN d.revision
END
FROM (SELECT 1) seed
LEFT JOIN heimdall_directory.deactivations d ON d.product_id=$1 AND d.environment=$2 AND d.identity_hash=$6
LEFT JOIN heimdall.identity_denials n ON n.product_id=$1 AND n.environment=$2 AND n.identity_hash=$6`

type DirectoryEnrollmentPlan struct {
	Issuer, OrganizationID, Subject, WorkspaceID, RuleID, ActorKey, Key string
	Plan                                                                []any
	Roles                                                               []string
	Existing                                                            bool
	ReactivationRevision                                                int64
}

type DirectoryEnrollmentAdmission struct {
	product, environment, issuer, org, subject, workspace, rule string
	actor, kind, key, plan                                      string
	roles                                                       []string
	binding                                                     []byte
	revision                                                    int64
	generation                                                  sql.NullInt64
}

type directoryEnrollmentAdmissionKey struct{}

func (a *DirectoryEnrollmentAdmission) Context(ctx context.Context) context.Context {
	return context.WithValue(ctx, directoryEnrollmentAdmissionKey{}, a)
}

func directoryEnrollmentFromContext(ctx context.Context) *DirectoryEnrollmentAdmission {
	admission, _ := ctx.Value(directoryEnrollmentAdmissionKey{}).(*DirectoryEnrollmentAdmission)
	return admission
}

func (a *DirectoryEnrollmentAdmission) scope() []any {
	return []any{a.product, a.environment, a.issuer, a.org, a.subject, a.binding, a.revision}
}

func (a *DirectoryEnrollmentAdmission) enrollment() []any {
	return []any{a.product, a.environment, a.issuer, a.org, a.subject, a.workspace, a.rule, a.plan, a.revision}
}

func (s *IdentityRecords) CaptureDirectoryEnrollment(ctx context.Context, p DirectoryEnrollmentPlan) (*DirectoryEnrollmentAdmission, error) {
	binding, err := identityBinding(p.Issuer, p.Subject)
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(p.Plan)
	if err != nil {
		return nil, contract.ErrInvalidArgument
	}
	kind := "add_member"
	if p.Existing {
		kind = "assign_roles"
	}
	a := &DirectoryEnrollmentAdmission{
		product: s.product, environment: s.environment, issuer: p.Issuer, org: p.OrganizationID, subject: p.Subject, workspace: p.WorkspaceID, rule: p.RuleID,
		actor: p.ActorKey, kind: kind, key: p.Key, plan: string(raw), roles: slices.Clone(p.Roles), binding: binding, revision: p.ReactivationRevision,
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	if err := s.db.QueryRowContext(ctx, directoryEnrollmentGeneration+" WHERE NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'", a.scope()...).Scan(&a.generation); err != nil {
		return nil, databaseError(ctx)
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	return a, nil
}

func (a *DirectoryEnrollmentAdmission) checkGeneration(ctx context.Context, tx *sql.Tx) error {
	var generation sql.NullInt64
	if err := tx.QueryRowContext(ctx, directoryEnrollmentGeneration, a.scope()...).Scan(&generation); err != nil {
		return err
	}
	if !generation.Valid || generation != a.generation {
		return contract.ErrConflict
	}
	return nil
}

func (a *DirectoryEnrollmentAdmission) admit(ctx context.Context, tx *sql.Tx, intent contract.Intent, key string) error {
	actor, err := contract.EncodeIdentity(intent.Actor.Issuer, intent.Actor.Subject)
	roles := slices.Clone(intent.Roles)
	slices.Sort(roles)
	if err != nil || intent.ProductID != a.product || intent.Environment != a.environment ||
		intent.Target.Issuer != a.issuer || intent.Target.Subject != a.subject || intent.WorkspaceID != a.workspace ||
		intent.Kind != a.kind || key != a.key || actor != a.actor || !slices.Equal(roles, a.roles) {
		return contract.ErrConflict
	}
	// Commit the journal and workspace reservation before a newer deny can take
	// this subject lock. No provider or graph I/O runs under it.
	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1::bigint)", identityLock(a.product, a.environment, a.binding)); err != nil {
		return err
	}
	if err := a.checkGeneration(ctx, tx); err != nil {
		return err
	}
	var approved bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM heimdall_directory.enrollments
 WHERE product_id=$1 AND environment=$2 AND issuer=$3 AND organization_id=$4
 AND subject=$5 AND workspace_id=$6 AND rule_id=$7 AND plan=$8::jsonb
 AND reactivation_revision=$9::bigint)`, a.enrollment()...).Scan(&approved); err != nil {
		return err
	}
	if !approved {
		return contract.ErrConflict
	}
	return nil
}

func (s *IdentityRecords) RecordDirectoryEnrollment(ctx context.Context, a *DirectoryEnrollmentAdmission) error {
	_, err := identityTransaction(ctx, s.db, identityLock(s.product, s.environment, a.binding), true, func(ctx context.Context, tx *sql.Tx) (bool, error) {
		if err := a.checkGeneration(ctx, tx); err != nil {
			return false, err
		}
		result, err := tx.ExecContext(ctx, `INSERT INTO heimdall_directory.enrollments(product_id,environment,issuer,organization_id,subject,workspace_id,rule_id,plan,reactivation_revision)
VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::bigint)
ON CONFLICT(product_id,environment,issuer,organization_id,subject,workspace_id,rule_id,reactivation_revision)
DO UPDATE SET plan=EXCLUDED.plan WHERE enrollments.plan=EXCLUDED.plan`, a.enrollment()...)
		return directoryEnrollmentWrite(result, err)
	})
	return err
}

func (s *IdentityRecords) ConfirmDirectoryEnrollment(ctx context.Context, issuer, org, subject, workspace, rule, operation string, revision int64) error {
	binding, err := identityBinding(issuer, subject)
	if err != nil {
		return err
	}
	_, err = identityTransaction(ctx, s.db, identityLock(s.product, s.environment, binding), true, func(ctx context.Context, tx *sql.Tx) (bool, error) {
		result, err := tx.ExecContext(ctx, `UPDATE heimdall_directory.enrollments SET operation_id=$8
WHERE product_id=$1 AND environment=$2 AND issuer=$3 AND organization_id=$4
 AND subject=$5 AND workspace_id=$6 AND rule_id=$7 AND (operation_id IS NULL OR operation_id=$8) AND reactivation_revision=$9`,
			s.product, s.environment, issuer, org, subject, workspace, rule, operation, revision)
		return directoryEnrollmentWrite(result, err)
	})
	return err
}

func directoryEnrollmentWrite(result sql.Result, err error) (bool, error) {
	if err != nil {
		return false, err
	}
	if count, err := result.RowsAffected(); err != nil || count != 1 {
		return false, contract.ErrConflict
	}
	return true, nil
}
