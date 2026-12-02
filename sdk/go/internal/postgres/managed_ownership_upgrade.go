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
	digest := sha256.Sum256(migration)
	if ctx == nil || db == nil || hex.EncodeToString(digest[:]) != managedOwnershipChecksum {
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
	if err = tx.QueryRowContext(ctx, managedOwnershipReadinessSQL, managedChecksum).Scan(&current); err != nil {
		return databaseError(ctx)
	}
	if current {
		return nil
	}
	if err = tx.QueryRowContext(ctx, managedLegacyReadinessSQL, managedChecksum).Scan(&legacy); err != nil || !legacy {
		return databaseError(ctx)
	}
	if _, err = tx.ExecContext(ctx, string(migration)); err != nil {
		return databaseError(ctx)
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO heimdall_managed.migrations(version,checksum) VALUES(2,$1)", managedOwnershipChecksum); err != nil {
		return databaseError(ctx)
	}
	if _, err = tx.ExecContext(ctx, "UPDATE heimdall_managed.schema_metadata SET database_version=2,reader_min=2,reader_max=2,writer_min=2,writer_max=2 WHERE singleton"); err != nil {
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
