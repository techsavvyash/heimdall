package postgres

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type managedExtension struct {
	schema, checksum, shape string
	lock                    int64
}

var rolePolicyExtension = managedExtension{
	schema:   "heimdall_rolepolicy",
	checksum: "d9914381686d199d50c2c3de3d5b877515e5c1533e10b0567169dce5dce1ce6e",
	lock:     74162486,
	shape: `
	 to_regclass('heimdall_rolepolicy.policies') IS NOT NULL
	 AND EXISTS (SELECT 1 FROM pg_catalog.pg_index
	         WHERE indrelid=to_regclass('heimdall_rolepolicy.operations')
	           AND indexrelid=to_regclass('heimdall_rolepolicy.rolepolicy_one_unfinished')
	           AND indisunique AND indisvalid AND indisready AND indpred IS NOT NULL)
	 AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
	         WHERE tgrelid=to_regclass('heimdall_managed.workspaces')
	           AND tgname='rolepolicy_workspace_guard' AND tgenabled IN ('O','A')
	           AND tgfoid=to_regprocedure('heimdall_rolepolicy.guard_workspace()'))
	 AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
	         WHERE tgrelid=to_regclass('heimdall_rolepolicy.operations')
	           AND tgname='rolepolicy_operation_guard' AND tgenabled IN ('O','A')
	           AND tgfoid=to_regprocedure('heimdall_rolepolicy.guard_operation()'))`,
}

var resourcesExtension = managedExtension{
	schema:   "heimdall_resources",
	checksum: "e9dd889c9ffdeb3cefe223f680e540a48df137cd624862f0d326a20dffca27a0",
	lock:     74162405,
	shape: `
	 heimdall_resources.ready()
	 AND to_regclass('heimdall_resources.assignments') IS NOT NULL
	 AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
	         WHERE conrelid=to_regclass('heimdall_resources.incarnations') AND contype='u' AND convalidated
	           AND pg_catalog.pg_get_constraintdef(oid)='UNIQUE (product_id, environment, workspace_id, resource_type, incarnation)')
	 AND EXISTS (SELECT 1 FROM pg_catalog.pg_index
	         WHERE indrelid=to_regclass('heimdall_resources.operations')
	           AND indexrelid=to_regclass('heimdall_resources.one_unfinished_resource_operation')
	           AND indisunique AND indisvalid AND indisready AND indpred IS NOT NULL)
	 AND to_regprocedure('heimdall_resources.reserve(text,text,text,bigint,text,text,jsonb)') IS NOT NULL
	 AND to_regprocedure('heimdall_resources.lock_gate(text,text,text,bigint)') IS NOT NULL
	 AND to_regprocedure('heimdall_resources.confirm(text,text,text,bigint,text,text)') IS NOT NULL
	 AND to_regprocedure('heimdall_resources.complete(text,text,text,bigint,text)') IS NOT NULL`,
}

// MigrateRolePolicy installs the selected role policy schema on a drained managed generation database.
func MigrateRolePolicy(ctx context.Context, db *sql.DB, migration []byte, writersDrained bool) error {
	return migrateManagedExtension(ctx, db, rolePolicyExtension, migration, writersDrained)
}

// MigrateResources installs the selected resource schema on a drained managed generation database.
func MigrateResources(ctx context.Context, db *sql.DB, migration []byte, writersDrained bool) error {
	return migrateManagedExtension(ctx, db, resourcesExtension, migration, writersDrained)
}

// CheckRolePolicyReadiness verifies the installed role policy schema without changing storage.
func CheckRolePolicyReadiness(ctx context.Context, db *sql.DB) error {
	return checkManagedExtension(ctx, db, rolePolicyExtension)
}

// CheckResourcesReadiness verifies the installed resource schema without changing storage.
func CheckResourcesReadiness(ctx context.Context, db *sql.DB) error {
	return checkManagedExtension(ctx, db, resourcesExtension)
}

func (f managedExtension) readiness() string {
	return `SELECT base.ready
		 AND (SELECT count(*) FROM ` + f.schema + `.schema_metadata)=1
		 AND EXISTS (SELECT 1 FROM ` + f.schema + `.schema_metadata
		         WHERE singleton AND reader_version=1 AND writer_version=1)
		 AND (SELECT count(*) FROM ` + f.schema + `.migrations)=1
		 AND EXISTS (SELECT 1 FROM ` + f.schema + `.migrations WHERE version=1 AND checksum=$8)
		 AND (` + f.shape + `)
		 FROM (` + membershipGenerationReadinessSQL + `) base`
}

func checkManagedExtension(ctx context.Context, db *sql.DB, f managedExtension) error {
	return checkReadiness(ctx, db, f.readiness(), append(retentionReadinessArgs(), managedChecksum, f.checksum)...)
}

func migrateManagedExtension(ctx context.Context, db *sql.DB, f managedExtension, migration []byte, writersDrained bool) error {
	digest := sha256.Sum256(migration)
	if ctx == nil || db == nil || !writersDrained || hex.EncodeToString(digest[:]) != f.checksum {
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
	// Share the deployment lock with prerequisite upgrades and acquire the
	// feature lock in the same order before reading an existing receipt.
	if _, err := tx.ExecContext(ctx, "SET LOCAL synchronous_commit='on'; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='20s'; SELECT pg_catalog.pg_advisory_xact_lock(74162401)"); err != nil {
		return databaseError(ctx)
	}
	if _, err := tx.ExecContext(ctx, "SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)", f.lock); err != nil {
		return databaseError(ctx)
	}
	args := append(retentionReadinessArgs(), managedChecksum)
	var ready, existing bool
	if err := tx.QueryRowContext(ctx, membershipGenerationReadinessSQL, args...).Scan(&ready); err != nil || !ready {
		return databaseError(ctx)
	}
	if err := tx.QueryRowContext(ctx, "SELECT pg_catalog.to_regnamespace($1) IS NOT NULL", f.schema).Scan(&existing); err != nil {
		return databaseError(ctx)
	}
	if !existing {
		if _, err := tx.ExecContext(ctx, string(migration)); err != nil {
			return databaseError(ctx)
		}
		// The checksum covers the selected SQL file. Its receipt is written by
		// the deployment tool in the same transaction as the feature schema.
		if _, err := tx.ExecContext(ctx, `CREATE TABLE `+f.schema+`.migrations (
			version integer PRIMARY KEY CHECK (version BETWEEN 1 AND 1000),
			checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
			applied_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
			);
			REVOKE ALL ON `+f.schema+`.migrations FROM PUBLIC`); err != nil {
			return databaseError(ctx)
		}
		if _, err := tx.ExecContext(ctx, "INSERT INTO "+f.schema+".migrations(version,checksum) VALUES(1,$1)", f.checksum); err != nil {
			return databaseError(ctx)
		}
	}
	if err := tx.QueryRowContext(ctx, f.readiness(), append(args, f.checksum)...).Scan(&ready); err != nil || !ready {
		return databaseError(ctx)
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	if existing {
		// An existing compatible installation was observed without writes.
		return nil
	}
	if err := tx.Commit(); err != nil {
		return contract.ErrOutcomeUnknown
	}
	return nil
}
