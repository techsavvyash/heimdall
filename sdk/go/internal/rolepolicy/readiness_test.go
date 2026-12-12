package rolepolicy

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"io"
	"os"
	"slices"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type readinessConnector struct{ row []driver.Value }

func (r readinessConnector) Connect(context.Context) (driver.Conn, error) {
	return readinessConn{row: r.row}, nil
}
func (r readinessConnector) Driver() driver.Driver { return nil }

type readinessConn struct {
	driver.Conn
	row []driver.Value
}

func (r readinessConn) Close() error { return nil }

func (r readinessConn) QueryContext(_ context.Context, _ string, _ []driver.NamedValue) (driver.Rows, error) {
	return &readinessRows{row: r.row}, nil
}

type readinessRows struct{ row []driver.Value }

func (r *readinessRows) Columns() []string {
	return []string{"ready", "lifecycle", "revision", "mutation_blocked", "binding", "body"}
}
func (r *readinessRows) Close() error { return nil }
func (r *readinessRows) Next(destination []driver.Value) error {
	if r.row == nil {
		return io.EOF
	}
	copy(destination, r.row)
	r.row = nil
	return nil
}

func TestRolePolicyBindingReadiness(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/fixtures/role-policy-readiness.json")
	if err != nil {
		t.Fatal(err)
	}
	var tests []struct {
		Name, Lifecycle, State, WorkspaceRevision, ObservedRevision, Error string
		Blocked, Readable                                                  bool
	}
	if err := json.Unmarshal(raw, &tests); err != nil {
		t.Fatal(err)
	}
	fixture := readFixture(t)
	cfg := definition(t, fixture, true, true)
	for _, test := range tests {
		t.Run(test.Name, func(t *testing.T) {
			var pin, state []byte
			if test.State != "missing" {
				binding := cfg.Binding
				if test.State == "previous" {
					binding.ModelID = "previous"
				}
				pin, _ = json.Marshal(binding)
				state, _ = json.Marshal(State{
					Revision: 1, Switches: map[string]map[string]bool{}, Defaults: map[string]map[string]bool{},
					Mapping: cfg.Mapping, Roles: []roleRecord{},
				})
			}
			db := sql.OpenDB(readinessConnector{row: []driver.Value{
				true, test.Lifecycle, test.WorkspaceRevision, test.Blocked, pin, state,
			}})
			t.Cleanup(func() { _ = db.Close() })
			store, err := NewPostgres(db)
			if err != nil {
				t.Fatal(err)
			}
			err = store.RequireBinding(t.Context(), fixture.Scope, cfg.Binding, test.ObservedRevision)
			if test.Error == "" && err != nil ||
				test.Error != "" && !errors.Is(err, contract.NewError(contract.Code(test.Error), "")) {
				t.Errorf("binding returned %v, want %s", err, test.Error)
			}
			err = store.Ready(t.Context(), fixture.Scope, cfg.Binding)
			if test.Readable && err != nil || !test.Readable && !errors.Is(err, contract.ErrUnavailable) {
				t.Errorf("read readiness returned %v, expected readable=%v", err, test.Readable)
			}
		})
	}
}

func TestRoleMaintenanceOnSuspendedWorkspace(t *testing.T) {
	f := readFixture(t)
	r := fixtureRuntime(f)
	store := r.ports.Store.(*fakeStore)
	store.suspended[f.Scope] = true
	cfg := definition(t, f, true, true)
	old := setup(t, f, cfg, r, f.Scope)
	_, err := old.Read(t.Context(), f.Scope, f.Actor)
	if !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("read a suspended workspace: %v", err)
	}
	change := Adjustment{Request: Request{1, "ordinary"}, Role: "editor", Permission: "document.publish", Enabled: true}
	if _, err := old.Set(t.Context(), f.Scope, f.Actor, change); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("edited a suspended workspace: %v", err)
	}
	previous := cfg.Binding
	cfg.Binding.ModelID = "candidate"
	cfg.Binding.ManifestVersion++
	next, err := New(cfg, r.ports)
	if err != nil {
		t.Fatal(err)
	}
	preview, err := next.Preview(t.Context(), f.Scope, f.Actor)
	if err != nil || preview.Previous != previous || preview.Revision != 1 {
		t.Fatalf("suspended preview: %+v, %v", preview, err)
	}
	r.quiescent = true
	migrated, err := next.Migrate(t.Context(), f.Scope, f.Actor, Migration{Request: Request{1, "migration"}, Proof: "writers_drained"})
	if err != nil || migrated.Status != "confirmed" || migrated.Revision != 2 {
		t.Fatalf("suspended migration: %+v, %v", migrated, err)
	}
	store.suspended[f.Scope] = false
	state, err := next.Read(t.Context(), f.Scope, f.Actor)
	if err != nil || state.Revision != 2 {
		t.Fatalf("resumed policy could not be read: %+v, %v", state, err)
	}
}

func TestRoleRecoveryOnSuspendedWorkspace(t *testing.T) {
	f := readFixture(t)
	r := fixtureRuntime(f)
	cfg := definition(t, f, true, true)
	api := setup(t, f, cfg, r, f.Scope)
	r.lost = true
	_, err := api.Set(t.Context(), f.Scope, f.Actor, Adjustment{
		Request: Request{1, "lost"}, Role: "editor", Permission: "document.publish", Enabled: true,
	})
	var unknown *contract.Error
	if !errors.Is(err, contract.ErrOutcomeUnknown) || !errors.As(err, &unknown) || unknown.OperationID == "" {
		t.Fatalf("failed to prepare uncertain operation: %v", err)
	}
	r.ports.Store.(*fakeStore).suspended[f.Scope] = true
	r.quiescent = true
	receipt, err := api.Recover(t.Context(), f.Scope, f.Actor, unknown.OperationID, "writers_drained")
	if err != nil || receipt.Status != "confirmed" || receipt.Revision != 2 {
		t.Fatalf("suspended recovery: %+v, %v", receipt, err)
	}
	if !slices.ContainsFunc(r.audits, func(event Audit) bool { return event.Recovery }) {
		t.Fatal("recovery did not audit the outcome")
	}
}
