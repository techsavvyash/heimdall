package postgres

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const managedGenerationChecksum = "f6702587c27382c2dba1162d3428059fe68a0ffe23ad1e67d78c5c4f9b091d8a"

const managedGenerationReadinessSQL = `SELECT NOT pg_is_in_recovery()
 AND current_setting('transaction_read_only')='off'
 AND current_setting('session_replication_role') IN ('origin','local')
 AND EXISTS(SELECT 1 FROM heimdall_managed.schema_metadata WHERE singleton AND database_version=4 AND state='ready'
   AND reader_min=6 AND reader_max=6 AND writer_min=6 AND writer_max=6)
 AND (SELECT count(*) FROM heimdall_managed.migrations)=4
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=1 AND checksum=$1)
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=2 AND checksum='` + managedOwnershipChecksum + `')
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=3 AND checksum='` + managedRetirementChecksum + `')
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=4 AND checksum='` + managedGenerationChecksum + `')
 AND to_regclass('heimdall_managed.membership_generations') IS NOT NULL
 AND EXISTS(SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid=to_regclass('heimdall_managed.operations')
   AND tgname='membership_generation_writer' AND tgenabled IN ('O','A')
   AND tgfoid=to_regprocedure('heimdall_managed.apply_membership_generation()'))
 AND EXISTS(SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid=to_regclass('heimdall.identity_denials')
   AND tgname='membership_generation_denial' AND tgenabled IN ('O','A')
   AND tgfoid=to_regprocedure('heimdall_managed.apply_membership_identity_denial()')) AS ready`

const managedRuntimeGenerationReady = `generations.ready AND EXISTS(
 SELECT 1 FROM heimdall.schema_metadata WHERE singleton AND state='ready'
  AND database_version=6 AND reader_min=6 AND reader_max=6 AND writer_min=6 AND writer_max=6)`

var managedRuntimeReadinessSources = " FROM (" + managedOnlyReadinessSQL + ") legacy CROSS JOIN (" + managedGenerationReadinessSQL + ") generations"
var managedRuntimeReadinessSQL = "SELECT legacy.ready OR (" + managedRuntimeGenerationReady + ") AS ready" + managedRuntimeReadinessSources
var managedWriteReadinessSQL = "SELECT CASE WHEN " + managedRuntimeGenerationReady +
	" THEN set_config('heimdall.managed_writer_protocol','6',true)='6' ELSE legacy.ready END AS ready" + managedRuntimeReadinessSources
var membershipGenerationReadinessSQL = "SELECT base.ready AND generations.ready AS ready FROM (" + boundRetentionReadinessSQL +
	") base CROSS JOIN (" + strings.ReplaceAll(managedGenerationReadinessSQL, "$1", "$7") + ") generations"

// CheckMembershipGenerationReadiness requires the installed v0.6 profile.
func CheckMembershipGenerationReadiness(ctx context.Context, db *sql.DB) error {
	return checkReadiness(ctx, db, membershipGenerationReadinessSQL, append(retentionReadinessArgs(), managedChecksum)...)
}

// ReadMembershipGeneration reads the active lifetime of a canonical principal on
// the primary. The caller still checks the authoritative graph and authorization.
func ReadMembershipGeneration(ctx context.Context, db *sql.DB, scope contract.WorkspaceScope, principal string) (int64, error) {
	if ctx == nil || db == nil || !valid(scope.ProductID, 64) || !valid(scope.Environment, 64) || !valid(scope.WorkspaceID, 128) {
		return 0, contract.ErrInvalidArgument
	}
	if _, err := contract.DecodeIdentity(principal); err != nil {
		return 0, contract.ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return 0, err
	}
	hash := sha256.Sum256([]byte(principal))
	args := append(retentionReadinessArgs(), managedChecksum, scope.ProductID, scope.Environment, scope.WorkspaceID, hash[:])
	var ready, denied bool
	var lifecycle, generation sql.NullString
	var blocked, active sql.NullBool
	err := db.QueryRowContext(ctx, `SELECT admission.ready,w.lifecycle,w.mutation_blocked,g.generation::text,g.active,
 EXISTS(SELECT 1 FROM heimdall.identity_denials n WHERE (n.product_id,n.environment,n.identity_hash)=($8,$9,$11))
 FROM (`+membershipGenerationReadinessSQL+`) admission
 LEFT JOIN heimdall_managed.workspaces w ON (w.product_id,w.environment,w.workspace_id)=($8,$9,$10)
 LEFT JOIN heimdall_managed.membership_generations g
 ON (g.product_id,g.environment,g.workspace_id,g.identity_hash)=($8,$9,$10,$11)`, args...).
		Scan(&ready, &lifecycle, &blocked, &generation, &active, &denied)
	if err != nil {
		return 0, databaseError(ctx)
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return 0, err
	}
	return decodeMembershipGeneration(ready, lifecycle, blocked, generation, active, denied)
}

func decodeMembershipGeneration(ready bool, lifecycle sql.NullString, blocked sql.NullBool, generation sql.NullString, active sql.NullBool, denied bool) (int64, error) {
	if !ready || lifecycle.Valid != blocked.Valid || generation.Valid != active.Valid || (!lifecycle.Valid && generation.Valid) {
		return 0, contract.ErrUnavailable
	}
	if blocked.Bool {
		return 0, contract.ErrUnavailable
	}
	if !lifecycle.Valid {
		return 0, nil
	}
	switch lifecycle.String {
	case "pending", "suspended", "tombstoned":
		return 0, nil
	case "active":
	default:
		return 0, contract.ErrUnavailable
	}
	if !generation.Valid {
		return 0, nil
	}
	value, valid := workspaceDecimal(&generation.String, maxSafe, true)
	if !valid {
		return 0, contract.ErrUnavailable
	}
	if denied || !active.Bool {
		return 0, nil
	}
	return value, nil
}
