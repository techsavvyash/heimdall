package postgres

import (
	"context"
	"database/sql"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"strings"
	"time"
)

const sessionChecksum = "f71db3eece51c3230c27c89a4e154bda18e15de3276b2e7eb0001a3e38c79cc4"
const readinessSQL = `SELECT NOT pg_is_in_recovery()
 AND current_setting('transaction_read_only') = 'off'
 AND (SELECT count(*) FROM heimdall.schema_metadata) = 1
 AND (SELECT count(*) FROM heimdall.schema_metadata WHERE singleton = true
   AND database_version = 1 AND state = 'ready'
   AND reader_min = 1 AND reader_max BETWEEN 1 AND 1000
   AND writer_min = 1 AND writer_max BETWEEN 1 AND 1000) = 1
 AND (SELECT count(*) FROM heimdall.migrations) = 1
 AND (SELECT count(*) FROM heimdall.migrations WHERE version = 1 AND checksum = $1) = 1 AS ready`

// CheckReadiness checks the bundled v1 policy in one primary database snapshot.
// It performs no DDL, initialization or recovery, and does not fence later migrations.
func CheckReadiness(ctx context.Context, db *sql.DB) error {
	return checkReadiness(ctx, db, readinessSQL, sessionChecksum)
}

const managedChecksum = "3df4dc62f6271691c56ac605c51012a97301b98c70454af62984cf253c066c55"

const managedOwnershipChecksum = "04e4119ec0cd01b2ffd07bf2d783dfaf3c6a2cd974fda287aa0cce4507ecc8e6"
const managedOwnershipReadinessSQL = `SELECT NOT pg_is_in_recovery()
 AND current_setting('transaction_read_only')='off'
 AND (SELECT count(*) FROM heimdall_managed.schema_metadata)=1
 AND EXISTS(SELECT 1 FROM heimdall_managed.schema_metadata WHERE singleton AND database_version=2 AND state='ready'
   AND reader_min=2 AND reader_max=2 AND writer_min=2 AND writer_max=2)
 AND (SELECT count(*) FROM heimdall_managed.migrations)=2
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=1 AND checksum=$1)
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=2 AND checksum='` + managedOwnershipChecksum + `') AS ready`

const managedRetirementChecksum = "a16f75a1cd9fd8c4c759707123f4c9abc46fdb3ea487f54bbe9cf0df34a1eb46"
const managedRetirementReadinessSQL = `SELECT NOT pg_is_in_recovery()
 AND current_setting('transaction_read_only')='off'
 AND (SELECT count(*) FROM heimdall_managed.schema_metadata)=1
 AND EXISTS(SELECT 1 FROM heimdall_managed.schema_metadata WHERE singleton AND database_version=3 AND state='ready'
   AND reader_min=3 AND reader_max=3 AND writer_min=3 AND writer_max=3)
 AND (SELECT count(*) FROM heimdall_managed.migrations)=3
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=1 AND checksum=$1)
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=2 AND checksum='` + managedOwnershipChecksum + `')
 AND EXISTS(SELECT 1 FROM heimdall_managed.migrations WHERE version=3 AND checksum='` + managedRetirementChecksum + `') AS ready`

var managedLegacyReadinessSQL = strings.ReplaceAll(readinessSQL, "heimdall.", "heimdall_managed.")
var managedOnlyReadinessSQL = "SELECT legacy.ready OR upgraded.ready OR retired.ready AS ready FROM (" + managedLegacyReadinessSQL + ") legacy CROSS JOIN (" + managedOwnershipReadinessSQL + ") upgraded CROSS JOIN (" + managedRetirementReadinessSQL + ") retired"
var managedReadinessSQL = "SELECT base.ready AND managed.ready AS ready FROM (" + readinessSQL + ") base CROSS JOIN (" + strings.ReplaceAll(managedOnlyReadinessSQL, "$1", "$2") + ") managed"

// CheckManagedReadiness observes both families in one primary statement snapshot.
func CheckManagedReadiness(ctx context.Context, db *sql.DB) error {
	return checkReadiness(ctx, db, managedReadinessSQL, sessionChecksum, managedChecksum)
}
func checkReadiness(ctx context.Context, db *sql.DB, query string, args ...any) error {
	if db == nil || ctx == nil {
		return contract.ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	var ready bool
	err := db.QueryRowContext(ctx, query, args...).Scan(&ready)
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return cancelled
	}
	if err != nil || !ready {
		return contract.ErrUnavailable
	}
	return nil
}

var managedAuditReadinessSQL = "SELECT base.ready AND managed.ready AS ready FROM (" + auditReadinessSQL + ") base CROSS JOIN (" + strings.ReplaceAll(managedOnlyReadinessSQL, "$1", "$3") + ") managed"

// CheckManagedAuditReadiness observes activated audit v2 and managed v1 together.
func CheckManagedAuditReadiness(ctx context.Context, db *sql.DB) error {
	return checkReadiness(ctx, db, managedAuditReadinessSQL, sessionChecksum, decisionChecksum, managedChecksum)
}

const keyUsageChecksum = "eb47f12e3a390f450d63fea50e8da47708e5e473c78bb14761b56cfdcc799bef"

var keyUsageReadinessSQL = strings.ReplaceAll(readinessSQL, "heimdall.", "heimdall_keys.")

func CheckKeyUsageReadiness(ctx context.Context, db *sql.DB) error {
	return checkReadiness(ctx, db, keyUsageReadinessSQL, keyUsageChecksum)
}

// CheckCapacityReadiness observes the activated v3 protocol without migrations.
func CheckCapacityReadiness(ctx context.Context, db *sql.DB) error {
	return checkReadiness(ctx, db, capacityReadinessSQL, sessionChecksum, decisionChecksum, capacityUpgradeChecksums[0], capacityUpgradeChecksums[1])
}

var managedCapacityReadinessSQL = "SELECT base.ready AND managed.ready AS ready FROM (" + capacityReadinessSQL + ") base CROSS JOIN (" + strings.ReplaceAll(managedOnlyReadinessSQL, "$1", "$5") + ") managed"

func CheckManagedCapacityReadiness(ctx context.Context, db *sql.DB) error {
	return checkReadiness(ctx, db, managedCapacityReadinessSQL, sessionChecksum, decisionChecksum, capacityUpgradeChecksums[0], capacityUpgradeChecksums[1], managedChecksum)
}

const setupChecksum = "d17603a8fe7865f9a94eab614c5e4f5110ad6ab9634f1bff808a2f5e39fa5ff6"

var setupReadinessSQL = strings.ReplaceAll(readinessSQL, "heimdall.", "heimdall_setup.")

func CheckSetupReadiness(ctx context.Context, db *sql.DB) error {
	return checkReadiness(ctx, db, setupReadinessSQL, setupChecksum)
}
