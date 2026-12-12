package postgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type extensionTestCase struct {
	name       string
	spec       managedExtension
	migrate    func(context.Context, *sql.DB, []byte, bool) error
	status     func(context.Context, *sql.DB) error
	breakShape string
	fixShape   string
}

var extensionCases = []extensionTestCase{
	{
		name: "rolepolicy", spec: rolePolicyExtension, migrate: MigrateRolePolicy, status: CheckRolePolicyReadiness,
		breakShape: "ALTER TABLE heimdall_managed.workspaces DISABLE TRIGGER rolepolicy_workspace_guard",
		fixShape:   "ALTER TABLE heimdall_managed.workspaces ENABLE TRIGGER rolepolicy_workspace_guard",
	},
	{
		name: "resources", spec: resourcesExtension, migrate: MigrateResources, status: CheckResourcesReadiness,
		breakShape: "ALTER INDEX heimdall_resources.one_unfinished_resource_operation RENAME TO renamed_resource_guard",
		fixShape:   "ALTER INDEX heimdall_resources.renamed_resource_guard RENAME TO one_unfinished_resource_operation",
	},
}

func readManagedExtension(t *testing.T, name string) []byte {
	t.Helper()
	file := filepath.Join("../../../../contracts/persistence", name, "0001.sql")
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestManagedExtensionChecksums(t *testing.T) {
	for _, tc := range extensionCases {
		t.Run(tc.name, func(t *testing.T) {
			var catalog struct {
				FormatVersion int
				Migrations    []struct {
					Version  int
					Path     string
					Checksum string
				}
			}
			raw, err := os.ReadFile(filepath.Join("../../../../contracts/persistence", tc.name, "catalog.json"))
			if err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(raw, &catalog); err != nil {
				t.Fatal(err)
			}
			source := readManagedExtension(t, tc.name)
			digest := sha256.Sum256(source)
			if catalog.FormatVersion != 1 || len(catalog.Migrations) != 1 || catalog.Migrations[0].Version != 1 ||
				catalog.Migrations[0].Path != "0001.sql" || catalog.Migrations[0].Checksum != tc.spec.checksum ||
				hex.EncodeToString(digest[:]) != tc.spec.checksum || bytes.ContainsRune(source, '\r') {
				t.Fatal("migration bytes, catalog and CLI pin must match")
			}
			if err := tc.migrate(t.Context(), &sql.DB{}, source, false); !errors.Is(err, contract.ErrInvalidArgument) {
				t.Fatalf("undrained installation = %v", err)
			}
			if err := tc.migrate(t.Context(), &sql.DB{}, append(source, '\n'), true); !errors.Is(err, contract.ErrInvalidArgument) {
				t.Fatalf("tampered installation = %v", err)
			}
			ctx, cancel := context.WithCancel(t.Context())
			cancel()
			if err := tc.migrate(ctx, &sql.DB{}, source, true); !errors.Is(err, contract.ErrCancelled) {
				t.Fatalf("pre-cancelled installation = %v", err)
			}
		})
	}
}

func TestManagedExtensionMigration(t *testing.T) {
	db := generationDatabase(t, "HEIMDALL_TEST_MANAGED_EXTENSION_DATABASE_URL")
	ctx := t.Context()
	if err := CheckMembershipGenerationReadiness(ctx, db); err != nil {
		t.Fatalf("requires a fully ready disposable managed-generation database: %v", err)
	}
	exec := func(t *testing.T, query string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range extensionCases {
		t.Run(tc.name, func(t *testing.T) {
			schema := tc.spec.schema
			source := readManagedExtension(t, tc.name)
			var found bool
			expectSchema := func(want bool) {
				t.Helper()
				if err := db.QueryRowContext(ctx, "SELECT to_regnamespace($1) IS NOT NULL", schema).Scan(&found); err != nil || found != want {
					t.Fatalf("schema exists = %t, want %t, error = %v", found, want, err)
				}
			}
			expectSchema(false)
			if err := tc.status(ctx, db); !errors.Is(err, contract.ErrUnavailable) {
				t.Fatalf("status accepted missing schema: %v", err)
			}
			expectSchema(false)
			exec(t, "UPDATE heimdall_v06.schema_metadata SET state='staged' WHERE singleton")
			if err := tc.migrate(ctx, db, source, true); !errors.Is(err, contract.ErrUnavailable) {
				t.Fatalf("staged prerequisite accepted: %v", err)
			}
			expectSchema(false)
			exec(t, "UPDATE heimdall_v06.schema_metadata SET state='ready' WHERE singleton")

			exec(t, "CREATE SCHEMA "+schema)
			if err := tc.migrate(ctx, db, source, true); !errors.Is(err, contract.ErrUnavailable) {
				t.Fatalf("migration adopted unledgered schema: %v", err)
			}
			exec(t, "DROP SCHEMA "+schema)

			results := make(chan error, 2)
			for range 2 {
				go func() { results <- tc.migrate(ctx, db, source, true) }()
			}
			for range 2 {
				if err := <-results; err != nil {
					t.Fatal(err)
				}
			}
			readReceipt := func() time.Time {
				t.Helper()
				var checksum string
				var appliedAt time.Time
				if err := db.QueryRowContext(ctx,
					"SELECT checksum,applied_at FROM "+schema+".migrations WHERE version=1",
				).Scan(&checksum, &appliedAt); err != nil || checksum != tc.spec.checksum {
					t.Fatalf("invalid receipt checksum %q, error %v", checksum, err)
				}
				return appliedAt
			}
			appliedAt := readReceipt()
			if err := tc.status(ctx, db); err != nil {
				t.Fatal(err)
			}
			if err := tc.migrate(ctx, db, source, true); err != nil || !readReceipt().Equal(appliedAt) {
				t.Fatalf("exact replay changed receipt or failed: %v", err)
			}

			exec(t, "UPDATE "+schema+".migrations SET checksum=repeat('0',64) WHERE version=1")
			if err := tc.status(ctx, db); !errors.Is(err, contract.ErrUnavailable) {
				t.Fatalf("status accepted an unknown migration checksum: %v", err)
			}
			if err := tc.migrate(ctx, db, source, true); !errors.Is(err, contract.ErrUnavailable) {
				t.Fatalf("migration repaired an unknown checksum: %v", err)
			}
			exec(t, "UPDATE "+schema+".migrations SET checksum=$1 WHERE version=1", tc.spec.checksum)

			exec(t, tc.breakShape)
			if err := tc.status(ctx, db); !errors.Is(err, contract.ErrUnavailable) {
				t.Fatalf("status accepted missing catalog protection: %v", err)
			}
			exec(t, tc.fixShape)
			if err := tc.status(ctx, db); err != nil {
				t.Fatalf("status refused restored schema: %v", err)
			}
		})
	}
}
