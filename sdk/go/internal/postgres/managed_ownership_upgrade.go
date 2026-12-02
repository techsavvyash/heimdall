package postgres

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// UpgradeManagedOwnership activates the immutable managed protocol 2 migration.
func UpgradeManagedOwnership(ctx context.Context, db *sql.DB, migration []byte) error {
	readiness := "SELECT ownership.ready OR retirement.ready FROM (" + managedOwnershipReadinessSQL +
		") ownership CROSS JOIN (" + managedRetirementReadinessSQL + ") retirement"
	return upgradeManaged(ctx, db, migration, 2, managedOwnershipChecksum, managedLegacyReadinessSQL, readiness)
}

// UpgradeManagedRetirement activates the immutable managed protocol 3 migration.
func UpgradeManagedRetirement(ctx context.Context, db *sql.DB, migration []byte) error {
	return upgradeManaged(ctx, db, migration, 3, managedRetirementChecksum, managedOwnershipReadinessSQL, managedRetirementReadinessSQL)
}

func upgradeManaged(ctx context.Context, db *sql.DB, migration []byte, version int, checksum, previous, readiness string) error {
	digest := sha256.Sum256(migration)
	if ctx == nil || db == nil || hex.EncodeToString(digest[:]) != checksum {
		return contract.ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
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
	if err = tx.QueryRowContext(ctx, readiness, managedChecksum).Scan(&current); err != nil {
		return databaseError(ctx)
	}
	if current {
		return nil
	}
	if err = tx.QueryRowContext(ctx, previous, managedChecksum).Scan(&legacy); err != nil || !legacy {
		return databaseError(ctx)
	}
	if _, err = tx.ExecContext(ctx, string(migration)); err != nil {
		return databaseError(ctx)
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO heimdall_managed.migrations(version,checksum) VALUES($1,$2)", version, checksum); err != nil {
		return databaseError(ctx)
	}
	if _, err = tx.ExecContext(ctx, "UPDATE heimdall_managed.schema_metadata SET database_version=$1,reader_min=$1,reader_max=$1,writer_min=$1,writer_max=$1 WHERE singleton", version); err != nil {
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
