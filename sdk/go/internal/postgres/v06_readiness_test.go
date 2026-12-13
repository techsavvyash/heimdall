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
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestV06ReadinessChecksum(t *testing.T) {
	const root = "../../../../contracts/persistence/v06/"
	content, err := os.ReadFile(root + "catalog.json")
	if err != nil {
		t.Fatal(err)
	}
	var catalog struct {
		FormatVersion int
		Migrations    []struct {
			Version  int
			Path     string
			Checksum string
		}
	}
	if err := json.Unmarshal(content, &catalog); err != nil {
		t.Fatal(err)
	}
	if catalog.FormatVersion != 1 || len(catalog.Migrations) != 1 {
		t.Fatal("unexpected v0.6 migration catalog")
	}
	migration := catalog.Migrations[0]
	if migration.Version != 1 || migration.Path != "0001.sql" || migration.Checksum != v06FoundationChecksum {
		t.Fatal("unknown v0.6 migration")
	}
	source, err := os.ReadFile(root + migration.Path)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(source)
	if bytes.ContainsRune(source, '\r') || hex.EncodeToString(sum[:]) != v06FoundationChecksum {
		t.Fatal("v0.6 migration differs from its pinned checksum")
	}
}

func TestV06ReadinessCancelled(t *testing.T) {
	db, err := sql.Open("postgres", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := CheckV06Readiness(ctx, db); !errors.Is(err, contract.ErrCancelled) {
		t.Fatal(err)
	}
}

func TestV06ReadinessLiveCutover(t *testing.T) {
	uri := os.Getenv("HEIMDALL_TEST_V06_DATABASE_URL")
	if uri == "" {
		t.Skip("requires a disposable staged v0.6 database")
	}
	db, err := sql.Open("postgres", uri)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	candidate := CheckV06Readiness(ctx, db)
	baseline := CheckRetentionVersion(ctx, db, 5, false)
	if os.Getenv("HEIMDALL_TEST_V06_READY") == "1" {
		if candidate != nil || !errors.Is(baseline, contract.ErrUnavailable) {
			t.Fatalf("candidate=%v; baseline=%v", candidate, baseline)
		}
	} else if !errors.Is(candidate, contract.ErrUnavailable) || baseline != nil {
		t.Fatalf("candidate=%v; baseline=%v", candidate, baseline)
	}
}
