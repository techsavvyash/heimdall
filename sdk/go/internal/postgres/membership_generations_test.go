package postgres

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const generationFixturePath = "../../../../contracts/fixtures/membership-generations.json"

func TestMembershipGenerationDecode(t *testing.T) {
	var fixture struct {
		Reads []struct {
			Name     string
			Row      []json.RawMessage
			Expected any
		}
	}
	readGenerationFixture(t, &fixture)
	for _, c := range fixture.Reads {
		t.Run(c.Name, func(t *testing.T) {
			var ready, denied bool
			var lifecycle, generation *string
			var blocked, active *bool
			for i, dest := range []any{&ready, &lifecycle, &blocked, &generation, &active, &denied} {
				if err := json.Unmarshal(c.Row[i], dest); err != nil {
					t.Fatal(err)
				}
			}
			var l, g sql.NullString
			var b, a sql.NullBool
			if lifecycle != nil {
				l = sql.NullString{String: *lifecycle, Valid: true}
			}
			if blocked != nil {
				b = sql.NullBool{Bool: *blocked, Valid: true}
			}
			if generation != nil {
				g = sql.NullString{String: *generation, Valid: true}
			}
			if active != nil {
				a = sql.NullBool{Bool: *active, Valid: true}
			}
			got, err := decodeMembershipGeneration(ready, l, b, g, a, denied)
			if c.Expected == "unavailable" {
				if got != 0 || !errors.Is(err, contract.ErrUnavailable) {
					t.Fatalf("generation %d, error %v", got, err)
				}
			} else if err != nil || got != int64(c.Expected.(float64)) {
				t.Fatalf("generation %d, error %v", got, err)
			}
		})
	}
}

func TestMembershipGenerationMigrationPin(t *testing.T) {
	source, err := os.ReadFile("../../../../contracts/persistence/managed/0004.sql")
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(source)
	if hex.EncodeToString(digest[:]) != managedGenerationChecksum {
		t.Fatal("membership generation migration checksum differs from the runtime pin")
	}
}

func TestMembershipGenerationUpgrade(t *testing.T) {
	db := generationDatabase(t, "HEIMDALL_TEST_MEMBERSHIP_GENERATION_UPGRADE_URL")
	ctx := context.Background()
	if err := CheckMembershipGenerationReadiness(ctx, db); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("legacy managed profile was accepted: %v", err)
	}
	f := journalData(t)
	b := f.Binding
	b.ProductID = "generation-upgrade"
	w, ops := generationWriters(t, db, b)
	intent := f.CreateIntent
	intent.ProductID = b.ProductID
	owner := intent.Actor
	ownerPrincipal, _ := contract.EncodeIdentity(owner.Issuer, owner.Subject)
	outsider, _ := contract.EncodeIdentity(owner.Issuer, "candidate-only")
	scope := contract.WorkspaceScope{ProductID: b.ProductID, Environment: b.Environment, WorkspaceID: "backfilled"}
	seed := startGenerationOperation(t, w, ops, intent, scope.WorkspaceID, "settled", 100)
	seed = advanceGenerationOperation(t, ops, seed, "dispatch", 101)
	seed = advanceGenerationOperation(t, ops, seed, "confirm", 102)
	advanceGenerationOperation(t, ops, seed, "complete", 103)
	if _, err := db.Exec(`INSERT INTO heimdall_managed.membership_candidates
 (product_id,environment,workspace_id,identity_hash,principal,observed_at)
 VALUES ($1,$2,$3,sha256(convert_to($4,'UTF8')),$4,103)`, b.ProductID, b.Environment, scope.WorkspaceID, outsider); err != nil {
		t.Fatal(err)
	}
	pendingScope := scope
	pendingScope.WorkspaceID = "journal-pending"
	pending := startGenerationOperation(t, w, ops, intent, pendingScope.WorkspaceID, "pending", 104)
	pending = advanceGenerationOperation(t, ops, pending, "dispatch", 105)
	pending = advanceGenerationOperation(t, ops, pending, "confirm", 106)

	source, err := os.ReadFile("../../../../contracts/persistence/managed/0004.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE heimdall_v06.schema_metadata SET state='staged' WHERE singleton"); err != nil {
		t.Fatal(err)
	}
	if err := UpgradeManagedMembershipGenerations(ctx, db, source); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("staged foundation was accepted: %v", err)
	}
	var installed bool
	if err := db.QueryRow("SELECT to_regclass('heimdall_managed.membership_generations') IS NOT NULL").Scan(&installed); err != nil || installed {
		t.Fatalf("failed precondition changed the database: installed=%t, %v", installed, err)
	}
	if _, err := db.Exec("UPDATE heimdall_v06.schema_metadata SET state='ready' WHERE singleton"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := UpgradeManagedMembershipGenerations(ctx, db, source); err != nil {
			t.Fatal(err)
		}
	}
	if err := CheckMembershipGenerationReadiness(ctx, db); err != nil {
		t.Fatal(err)
	}
	if got, err := ReadMembershipGeneration(ctx, db, scope, ownerPrincipal); got != 1 || err != nil {
		t.Fatalf("unexpected backfill: %d, %v", got, err)
	}
	if got, err := ReadMembershipGeneration(ctx, db, scope, outsider); got != 0 || err != nil {
		t.Fatalf("candidate-only identity gained a generation: %d, %v", got, err)
	}
	if got, err := ReadMembershipGeneration(ctx, db, pendingScope, ownerPrincipal); got != 0 || !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("uncompleted operation opened its workspace: %d, %v", got, err)
	}
	if _, err := db.Exec("UPDATE heimdall_managed.operations SET state='completed' WHERE product_id=$1 AND environment=$2 AND operation_id='pending'", b.ProductID, b.Environment); err == nil {
		t.Fatal("a writer without protocol admission completed an operation")
	}
	advanceGenerationOperation(t, ops, pending, "complete", 107)
	if got, err := ReadMembershipGeneration(ctx, db, pendingScope, ownerPrincipal); got != 1 || err != nil {
		t.Fatalf("pending operation did not create a generation after replay: %d, %v", got, err)
	}
	if _, err := db.Exec("ALTER TABLE heimdall_managed.operations DISABLE TRIGGER membership_generation_writer"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := db.Exec("ALTER TABLE heimdall_managed.operations ENABLE TRIGGER membership_generation_writer"); err != nil {
			t.Error(err)
		}
	})
	if got, err := ReadMembershipGeneration(ctx, db, pendingScope, ownerPrincipal); got != 0 || !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("incomplete installation was admitted: %d, %v", got, err)
	}
	if err := UpgradeManagedMembershipGenerations(ctx, db, source); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("retry accepted an incomplete installation: %v", err)
	}
	if _, err := w.Get(ctx, pendingScope.WorkspaceID); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("legacy managed reads skipped the protocol 6 gate: %v", err)
	}
}

func TestMembershipGenerationLive(t *testing.T) {
	db := generationDatabase(t, "HEIMDALL_TEST_MEMBERSHIP_GENERATION_DATABASE_URL")
	ctx := context.Background()
	if err := CheckMembershipGenerationReadiness(ctx, db); err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Lifecycle []struct {
			Kind          string
			Owner, Member int64
			Recover       bool
		}
	}
	readGenerationFixture(t, &fixture)
	f := journalData(t)
	b := f.Binding
	b.ProductID = "generation-go"
	workspaces, operations := generationWriters(t, db, b)
	scope := contract.WorkspaceScope{ProductID: b.ProductID, Environment: b.Environment, WorkspaceID: "lifetime"}
	owner := f.CreateIntent.Actor
	member := contract.Identity{Issuer: owner.Issuer, Subject: "member"}
	const directory, rule = "generation-directory", "rule"
	identities, err := NewRetainedRuntimeIdentityRecords(db, b.ProductID, b.Environment)
	if err != nil {
		t.Fatal(err)
	}
	mustRead := func(t *testing.T, scope contract.WorkspaceScope, identity contract.Identity, want int64) {
		t.Helper()
		principal, _ := contract.EncodeIdentity(identity.Issuer, identity.Subject)
		got, err := ReadMembershipGeneration(ctx, db, scope, principal)
		if err != nil || got != want {
			t.Fatalf("generation %d, want %d, error %v", got, want, err)
		}
	}
	var directoryRevision int64
	var completedOperation string
	for index, step := range fixture.Lifecycle {
		t.Run(step.Kind+fmt.Sprint(index), func(t *testing.T) {
			now := int64(100 + index*10)
			switch step.Kind {
			case "deny":
				if _, err := identities.RecordDirectoryDeactivation(ctx, member.Issuer, member.Subject, directory, "inactive", now); err != nil {
					t.Fatal(err)
				}
				if err := db.QueryRow(`SELECT revision FROM heimdall_directory.deactivations
 WHERE (product_id,environment,issuer,subject)=($1,$2,$3,$4)`, b.ProductID, b.Environment, member.Issuer, member.Subject).Scan(&directoryRevision); err != nil {
					t.Fatal(err)
				}
				if err := identities.CompleteDirectoryCleanup(ctx, member.Issuer, directory, member.Subject, directoryRevision); err != nil {
					t.Fatal(err)
				}
				if _, err := identities.PrepareDirectoryReactivation(ctx, member.Issuer, directory, member.Subject, directoryRevision, now+1); err != nil {
					t.Fatal(err)
				}
			case "release", "release_approved":
				approved := map[string]bool{}
				if step.Kind == "release_approved" {
					approved[scope.WorkspaceID+":"+rule] = true
					if _, err := db.Exec(`INSERT INTO heimdall_directory.enrollments
 (product_id,environment,issuer,organization_id,subject,workspace_id,rule_id,plan,reactivation_revision,operation_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,'[]'::jsonb,$8,$9)`, b.ProductID, b.Environment, member.Issuer, directory, member.Subject, scope.WorkspaceID, rule, directoryRevision, completedOperation); err != nil {
						t.Fatal(err)
					}
				}
				if err := identities.ReleaseDirectoryReactivation(ctx, member.Issuer, directory, member.Subject, directoryRevision, approved); err != nil {
					t.Fatal(err)
				}
			default:
				id := fmt.Sprintf("generation-%d", index)
				intent := f.CreateIntent
				intent.ProductID = b.ProductID
				intent.Kind, intent.WorkspaceID = step.Kind, scope.WorkspaceID
				intent.Name, intent.Target = "", member
				if step.Kind == "create_workspace" {
					intent.Name, intent.WorkspaceID, intent.Target = f.CreateIntent.Name, "", owner
				} else if step.Kind == "retire_workspace" {
					intent.Target = owner
				}
				op := startGenerationOperation(t, workspaces, operations, intent, scope.WorkspaceID, id, now)
				principal, _ := contract.EncodeIdentity(owner.Issuer, owner.Subject)
				if _, err := ReadMembershipGeneration(ctx, db, scope, principal); !errors.Is(err, contract.ErrUnavailable) {
					t.Fatalf("open operation did not close the workspace gate: %v", err)
				}
				transitions := []string{"dispatch", "confirm", "complete"}
				if step.Recover {
					transitions = []string{"dispatch", "uncertain", "recover", "confirm", "complete"}
				}
				for i, transition := range transitions {
					op = advanceGenerationOperation(t, operations, op, transition, now+1+int64(i))
				}
				replay := startGenerationOperation(t, workspaces, operations, intent, scope.WorkspaceID, id, now)
				if replay.Generation != op.Generation || replay.State != "completed" {
					t.Fatal("terminal operation did not replay")
				}
				completedOperation = op.OperationID
			}
			mustRead(t, scope, owner, step.Owner)
			mustRead(t, scope, member, step.Member)
			otherProduct, otherEnvironment := scope, scope
			otherProduct.ProductID = "generation-other"
			otherEnvironment.Environment = "generation-other"
			mustRead(t, otherProduct, owner, 0)
			mustRead(t, otherEnvironment, member, 0)
		})
	}
}

func readGenerationFixture(t *testing.T, dest any) {
	t.Helper()
	raw, err := os.ReadFile(generationFixturePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, dest); err != nil {
		t.Fatal(err)
	}
}

func generationDatabase(t *testing.T, variable string) *sql.DB {
	t.Helper()
	uri := os.Getenv(variable)
	if uri == "" {
		t.Skip("requires a disposable v0.6 database")
	}
	db, err := sql.Open("postgres", uri)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func generationWriters(t *testing.T, db *sql.DB, b OperationBinding) (*WorkspaceRecords, *OperationRecords) {
	t.Helper()
	workspaces, err := NewRetainedWorkspaceRecords(db, b.ProductID, b.Environment)
	if err != nil {
		t.Fatal(err)
	}
	operations, err := NewRetainedOperationRecords(db, b, nil)
	if err != nil {
		t.Fatal(err)
	}
	return workspaces, operations
}

func startGenerationOperation(t *testing.T, workspaces *WorkspaceRecords, operations *OperationRecords, intent contract.Intent, workspace, id string, now int64) *ManagedOperation {
	t.Helper()
	ctx := context.Background()
	allocation := OperationAllocation{WorkspaceID: workspace, OperationID: id, EventID: id, RequestID: "generation", PolicyVersion: "policy", OccurredAt: now, RecordedAt: now}
	payload, err := json.Marshal(intent)
	if err != nil {
		t.Fatal(err)
	}
	var op *ManagedOperation
	if intent.Kind == "create_workspace" {
		op, err = operations.Create(ctx, payload, id, allocation)
	} else {
		w, e := workspaces.Get(ctx, workspace)
		if e != nil || w == nil {
			t.Fatal(w, e)
		}
		op, err = operations.BeginMembership(ctx, payload, id, allocation, w.Revision)
	}
	if err != nil {
		t.Fatal(err)
	}
	return op
}

func advanceGenerationOperation(t *testing.T, operations *OperationRecords, op *ManagedOperation, transition string, now int64) *ManagedOperation {
	t.Helper()
	m := transitionMeta(op.OperationID+"-"+transition, now)
	if transition == "recover" {
		m.RecoveryOperator = "recovery"
	}
	updated, err := operations.Advance(context.Background(), op.OperationID, op.Intent.Actor, op.Generation, transition, m)
	if err != nil {
		t.Fatal(err)
	}
	return updated
}
