package postgres

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// UpgradeManagedOwnership activates the immutable managed protocol 2 migration.
func UpgradeManagedOwnership(ctx context.Context, db *sql.DB, migration []byte) error {
	readiness := "SELECT ownership.ready OR retirement.ready FROM (" + managedOwnershipReadinessSQL +
		") ownership CROSS JOIN (" + managedRetirementReadinessSQL + ") retirement"
	return upgradeManaged(ctx, db, migration, 2, 2, managedOwnershipChecksum, managedLegacyReadinessSQL, readiness, managedChecksum)
}

// UpgradeManagedRetirement activates the immutable managed protocol 3 migration.
func UpgradeManagedRetirement(ctx context.Context, db *sql.DB, migration []byte) error {
	return upgradeManaged(ctx, db, migration, 3, 3, managedRetirementChecksum, managedOwnershipReadinessSQL, managedRetirementReadinessSQL, managedChecksum)
}

// UpgradeManagedMembershipGenerations opts a drained managed deployment into protocol 6.
func UpgradeManagedMembershipGenerations(ctx context.Context, db *sql.DB, migration []byte) error {
	previous := "SELECT base.ready AND legacy.ready FROM (" + boundRetentionReadinessSQL +
		") base CROSS JOIN (" + strings.ReplaceAll(managedRetirementReadinessSQL, "$1", "$7") + ") legacy"
	return upgradeManaged(ctx, db, migration, 4, 6, managedGenerationChecksum, previous, membershipGenerationReadinessSQL, append(retentionReadinessArgs(), managedChecksum)...)
}

func upgradeManaged(ctx context.Context, db *sql.DB, migration []byte, version, protocol int, checksum, previous, readiness string, readinessArgs ...any) error {
	digest := sha256.Sum256(migration)
	if ctx == nil || db == nil || hex.EncodeToString(digest[:]) != checksum {
		return contract.ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return databaseError(ctx)
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "SET LOCAL synchronous_commit='on'; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='20s'"); err != nil {
		return databaseError(ctx)
	}
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(74162401)"); err != nil {
		return databaseError(ctx)
	}
	var current, legacy bool
	if err = tx.QueryRowContext(ctx, readiness, readinessArgs...).Scan(&current); err != nil {
		return databaseError(ctx)
	}
	if current {
		return nil
	}
	if err = tx.QueryRowContext(ctx, previous, readinessArgs...).Scan(&legacy); err != nil || !legacy {
		return databaseError(ctx)
	}
	if _, err = tx.ExecContext(ctx, string(migration)); err != nil {
		return databaseError(ctx)
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO heimdall_managed.migrations(version,checksum) VALUES($1,$2)", version, checksum); err != nil {
		return databaseError(ctx)
	}
	if _, err = tx.ExecContext(ctx, "UPDATE heimdall_managed.schema_metadata SET database_version=$1,reader_min=$2,reader_max=$2,writer_min=$2,writer_max=$2 WHERE singleton", version, protocol); err != nil {
		return databaseError(ctx)
	}
	if err = tx.QueryRowContext(ctx, readiness, readinessArgs...).Scan(&current); err != nil || !current {
		return databaseError(ctx)
	}
	if err = contract.CheckCancellation(ctx); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return contract.ErrOutcomeUnknown
	}
	return nil
}
