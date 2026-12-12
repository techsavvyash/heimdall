package postgres

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strconv"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestDirectoryEnrollmentAdmissionPostgres(t *testing.T) {
	dsn := os.Getenv("HEIMDALL_TEST_DIRECTORY_DB")
	if dsn == "" {
		t.Skip("directory database")
	}
	var fixture struct {
		OrganizationID               string
		CleanupWithPendingEnrollment string
		Roles                        []string
		Cases                        []struct {
			ID, Pause, Kind string
			Prepared        bool
		}
	}
	data, err := os.ReadFile("../../../../contracts/fixtures/directory-enrollment-admission-v1.json")
	if err != nil || json.Unmarshal(data, &fixture) != nil {
		t.Fatal("read directory admission fixture", err)
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	journal := journalData(t)
	journal.Binding.ProductID = "directory-admission-go"
	b := journal.Binding
	identities, err := NewRetainedRuntimeIdentityRecords(db, b.ProductID, b.Environment)
	if err != nil {
		t.Fatal(err)
	}
	operations, err := NewRetainedOperationRecords(db, b, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	actor := journal.CreateIntent.Actor
	actorKey, err := contract.EncodeIdentity(actor.Issuer, actor.Subject)
	if err != nil {
		t.Fatal(err)
	}
	org, issuer := fixture.OrganizationID, actor.Issuer
	for _, c := range fixture.Cases {
		t.Run(c.ID, func(t *testing.T) {
			cutover := func() int64 {
				if _, err := identities.RecordDirectoryDeactivation(ctx, issuer, c.ID, org, "inactive", 1); err != nil {
					t.Fatal(err)
				}
				items, err := identities.PendingDirectoryCleanup(ctx, issuer, org, 0, 1)
				if err != nil || len(items) != 1 || items[0].Subject != c.ID {
					t.Fatal("pending cleanup", items, err)
				}
				revision, err := strconv.ParseInt(items[0].Revision, 10, 64)
				if err != nil {
					t.Fatal(err)
				}
				if err := identities.CompleteDirectoryCleanup(ctx, issuer, org, c.ID, revision); err != nil {
					t.Fatal(err)
				}
				if _, err := identities.PrepareDirectoryReactivation(ctx, issuer, org, c.ID, revision, 2); err != nil {
					t.Fatal(err)
				}
				return revision
			}
			workspace := membershipSeed(t, db, b.ProductID, c.ID, "active", false)
			var revision int64
			if c.Prepared {
				revision = cutover()
			}
			plan := []any{actorKey}
			if c.Kind == "assign_roles" {
				plan = append(plan, fixture.Roles, []string{})
			} else {
				for _, role := range fixture.Roles {
					plan = append(plan, role)
				}
			}
			approval := DirectoryEnrollmentPlan{
				Issuer: issuer, OrganizationID: org, Subject: c.ID, WorkspaceID: c.ID,
				RuleID: "employee", ActorKey: actorKey, Key: c.ID, Plan: plan, Roles: fixture.Roles,
				Existing: c.Kind == "assign_roles", ReactivationRevision: revision,
			}
			first, err := identities.CaptureDirectoryEnrollment(ctx, approval)
			if err != nil {
				t.Fatal(err)
			}
			if c.Pause == "before-journal" {
				if err := identities.RecordDirectoryEnrollment(ctx, first); err != nil {
					t.Fatal(err)
				}
			}
			newer := cutover()
			if newer == revision {
				t.Fatal("cutover did not advance revision")
			}
			if err := identities.ReleaseDirectoryReactivation(ctx, issuer, org, c.ID, newer, nil); err != nil {
				t.Fatal(err)
			}
			if denied, err := identities.IsIdentityDenied(ctx, issuer, c.ID); denied || err != nil {
				t.Fatal("release did not clear denial", denied, err)
			}
			if c.Pause == "before-record" {
				if err := identities.RecordDirectoryEnrollment(ctx, first); !errors.Is(err, contract.ErrConflict) {
					t.Fatal("stale observation recorded a plan", err)
				}
			}
			intent := journal.CreateIntent
			intent.ProductID, intent.WorkspaceID, intent.Name, intent.Kind = b.ProductID, c.ID, "", c.Kind
			intent.Target = contract.Identity{Issuer: issuer, Subject: c.ID}
			intent.Roles = fixture.Roles
			raw, err := json.Marshal(intent)
			if err != nil {
				t.Fatal(err)
			}
			begin := func(call *DirectoryEnrollmentAdmission, key, operation string) (*ManagedOperation, error) {
				return operations.BeginMembership(call.Context(ctx), raw, key, membershipAllocation(journal, c.ID, operation, 200), workspace)
			}
			if _, err := begin(first, approval.Key, c.ID); !errors.Is(err, contract.ErrConflict) {
				t.Fatal("stale approval reserved a workspace", err)
			}
			var storedRevision string
			var blocked bool
			var intents, events int
			if err := db.QueryRowContext(ctx, `SELECT w.revision::text,w.mutation_blocked,
          (SELECT count(*) FROM heimdall_managed.operations WHERE product_id=$1 AND environment=$2 AND workspace_id=$3),
          (SELECT count(*) FROM heimdall.audit_events WHERE product_id=$1 AND environment=$2 AND event_id=$3)
        FROM heimdall_managed.workspaces w WHERE product_id=$1 AND environment=$2 AND workspace_id=$3`,
				b.ProductID, b.Environment, c.ID).Scan(&storedRevision, &blocked, &intents, &events); err != nil || storedRevision != workspace || blocked || intents != 0 || events != 0 {
				t.Fatal("stale approval left state", storedRevision, blocked, intents, events, err)
			}
			approval.ReactivationRevision, approval.Key, approval.RuleID = 0, c.ID+"-fresh", "approved-fresh"
			fresh, err := identities.CaptureDirectoryEnrollment(ctx, approval)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := begin(fresh, approval.Key, approval.Key); !errors.Is(err, contract.ErrConflict) {
				t.Fatal("approval without matching plan reserved a workspace", err)
			}
			if err := identities.RecordDirectoryEnrollment(ctx, fresh); err != nil {
				t.Fatal(err)
			}
			pending, err := begin(fresh, approval.Key, approval.Key)
			if err != nil || pending.State != "pending" || pending.Generation != 1 || pending.DispatchCount != 0 {
				t.Fatal("fresh approval failed", pending, err)
			}
			retry, err := begin(fresh, approval.Key, c.ID+"-retry")
			if err != nil || !reflect.DeepEqual(retry, pending) {
				t.Fatal("retry did not return the same durable intent", retry, err)
			}

			if _, err = identities.RecordDirectoryDeactivation(ctx, issuer, c.ID, org, "inactive", 3); err != nil {
				t.Fatal(err)
			}
			awaiting, err := identities.PendingDirectoryCleanup(ctx, issuer, org, 0, 1)
			if err != nil || len(awaiting) != 1 || awaiting[0].Subject != c.ID {
				t.Fatal("pending cleanup", awaiting, err)
			}
			paused, err := strconv.ParseInt(awaiting[0].Revision, 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			if err := identities.CompleteDirectoryCleanup(ctx, issuer, org, c.ID, paused); !errors.Is(err, contract.ErrConflict) || fixture.CleanupWithPendingEnrollment != "conflict" {
				t.Fatal("cleanup bypassed active journal", err)
			}
			if _, err = identities.PrepareDirectoryReactivation(ctx, issuer, org, c.ID, paused, 4); !errors.Is(err, contract.ErrConflict) {
				t.Fatal("prepared despite pending enrollment", err)
			}
			if _, err = operations.Advance(ctx, pending.OperationID, actor, pending.Generation, "cancel", transitionMeta(c.ID+"-cancel", 201)); err != nil {
				t.Fatal(err)
			}
			if err := identities.CompleteDirectoryCleanup(ctx, issuer, org, c.ID, paused); err != nil {
				t.Fatal(err)
			}
			if _, err = identities.PrepareDirectoryReactivation(ctx, issuer, org, c.ID, paused, 4); err != nil {
				t.Fatal(err)
			}
			if err = identities.ReleaseDirectoryReactivation(ctx, issuer, org, c.ID, paused, map[string]bool{}); err != nil {
				t.Fatal(err)
			}
		})
	}
}
