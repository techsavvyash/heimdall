package rolepolicy

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strconv"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type profile struct {
	Name                 string
	Edit, Custom         bool
	MayAdjust, MayCreate bool
	ModelHash            string
}
type fixture struct {
	Scope            Scope
	Actor, Target    string
	DefaultManifest  contract.Manifest
	Profiles         []profile
	GenerationTuples []struct {
		Generation int64
		Object     string
	}
}

func readFixture(t *testing.T) fixture {
	t.Helper()
	body, err := os.ReadFile("../../../../contracts/fixtures/workspace-role-policy.json")
	if err != nil {
		t.Fatal(err)
	}
	var result fixture
	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatal(err)
	}
	return result
}
func definition(t *testing.T, f fixture, edit, custom bool) Definition {
	t.Helper()
	manifest := f.DefaultManifest
	manifest.WorkspaceRoleControls = &contract.WorkspaceRoleControls{
		EditPredefined: edit, ProtectedPermissions: []string{"members.manage"},
		CustomRoles: &contract.CustomRoleControls{Enabled: custom},
	}
	if custom {
		manifest.WorkspaceRoleControls.CustomRoles.AllowedPermissions = []string{"document.read", "document.publish"}
		manifest.WorkspaceRoleControls.CustomRoles.AssignmentRoles = []string{"owner"}
	}
	model, err := contract.CompileTenantModel(manifest, contract.Binding{ProductID: f.Scope.ProductID, ClientKey: "web", ManifestVersion: 1})
	if err != nil {
		t.Fatal(err)
	}
	return Definition{Binding: Binding{StoreID: "store", ModelID: "pinned", ModelHash: model.ModelHash, ManifestVersion: 1}, Mapping: *model.RolePolicy}
}

type fakeStore struct {
	snapshots  map[Scope]Snapshot
	suspended  map[Scope]bool
	operations map[struct {
		Scope
		ID string
	}]JournalEntry
}

func (s *fakeStore) Load(ctx context.Context, scope Scope) (Snapshot, error) {
	if s.suspended[scope] {
		return Snapshot{}, contract.ErrUnavailable
	}
	return s.LoadMaintenance(ctx, scope)
}

func (s *fakeStore) LoadMaintenance(_ context.Context, scope Scope) (Snapshot, error) {
	snapshot, ok := s.snapshots[scope]
	if !ok {
		return Snapshot{WorkspaceRevision: "1"}, nil
	}
	return snapshot, nil
}
func (s *fakeStore) Ready(ctx context.Context, scope Scope, binding Binding) error {
	snapshot, _ := s.Load(ctx, scope)
	if snapshot.Blocked || snapshot.Binding == nil || *snapshot.Binding != binding {
		return contract.ErrUnavailable
	}
	return nil
}
func (s *fakeStore) Find(_ context.Context, scope Scope, id string) (*JournalEntry, error) {
	entry, ok := s.operations[struct {
		Scope
		ID string
	}{scope, id}]
	if !ok {
		return nil, nil
	}
	return &entry, nil
}
func (s *fakeStore) Begin(ctx context.Context, scope Scope, revision string, operation Operation) error {
	snapshot, _ := s.LoadMaintenance(ctx, scope)
	key := struct {
		Scope
		ID string
	}{scope, operation.ID}
	if _, exists := s.operations[key]; exists || snapshot.Blocked || snapshot.WorkspaceRevision != revision ||
		(s.suspended[scope] && operation.Action != Initialize && operation.Action != Migrate) {
		return contract.ErrConflict
	}
	n, _ := strconv.Atoi(revision)
	snapshot.Blocked = true
	snapshot.WorkspaceRevision = strconv.Itoa(n + 1)
	s.snapshots[scope] = snapshot
	s.operations[key] = JournalEntry{Operation: operation}
	return nil
}
func (s *fakeStore) Finish(_ context.Context, scope Scope, operation Operation, status string) (Receipt, error) {
	key := struct {
		Scope
		ID string
	}{scope, operation.ID}
	entry := s.operations[key]
	if entry.Receipt != nil {
		return *entry.Receipt, nil
	}
	receipt := Receipt{OperationID: operation.ID, Status: status, Revision: operation.BaseRevision, RoleID: operation.RoleID}
	snapshot := s.snapshots[scope]
	if status == "confirmed" {
		receipt.Revision = operation.Next.Revision
		snapshot.State = &operation.Next
		snapshot.Binding = &operation.Binding
	}
	snapshot.Blocked = false
	n, _ := strconv.Atoi(snapshot.WorkspaceRevision)
	snapshot.WorkspaceRevision = strconv.Itoa(n + 1)
	s.snapshots[scope] = snapshot
	entry.Receipt = &receipt
	s.operations[key] = entry
	return receipt, nil
}

type runtime struct {
	ports                                    Ports
	tuples                                   map[Tuple]bool
	audits                                   []Audit
	lost, quiescent, failAudit, allow, grant bool
	generation                               int64
	roles                                    map[string]bool
}

func fixtureRuntime(f fixture) *runtime {
	r := &runtime{tuples: map[Tuple]bool{}, allow: true, grant: true, generation: 1, roles: map[string]bool{"owner": true}}
	r.ports = Ports{
		Store: &fakeStore{snapshots: map[Scope]Snapshot{}, suspended: map[Scope]bool{}, operations: map[struct {
			Scope
			ID string
		}]JournalEntry{}},
		Authorize: func(context.Context, Scope, Authorization) (bool, error) { return r.allow, nil },
		Generation: func(_ context.Context, _ Scope, subject string) (int64, error) {
			if subject == f.Actor {
				return 1, nil
			}
			return r.generation, nil
		},
		HasRole:  func(_ context.Context, _ Scope, _ string, role string) (bool, error) { return r.roles[role], nil },
		CanGrant: func(context.Context, Scope, string, string) (bool, error) { return r.grant, nil },
		Apply: func(_ context.Context, _ Scope, _ Binding, changes []Change) error {
			for _, change := range changes {
				if change.Present {
					r.tuples[change.Tuple] = true
				} else {
					delete(r.tuples, change.Tuple)
				}
			}
			if r.lost {
				return errors.New("lost reply")
			}
			return nil
		},
		Matches: func(_ context.Context, _ Scope, _ Binding, changes []Change) (bool, error) {
			for _, change := range changes {
				if r.tuples[change.Tuple] != change.Present {
					return false, nil
				}
			}
			return true, nil
		},
		Audit: func(_ context.Context, _ Scope, a Audit) error {
			if r.failAudit && a.Phase == "confirmed" {
				return errors.New("durable audit unavailable")
			}
			r.audits = append(r.audits, a)
			return nil
		},
		VerifyQuiescence: func(context.Context, Scope, Binding, string, string) (bool, error) { return r.quiescent, nil },
	}
	return r
}

func setup(t *testing.T, f fixture, d Definition, r *runtime, scopes ...Scope) *Service {
	t.Helper()
	service, err := New(d, r.ports)
	if err != nil {
		t.Fatal(err)
	}
	for _, scope := range scopes {
		if _, err := service.Read(t.Context(), scope, f.Actor); !errors.Is(err, contract.ErrUnavailable) {
			t.Fatalf("read without initialization: %v", err)
		}
		if _, err := service.Initialize(t.Context(), scope, f.Actor, Initialization{IdempotencyKey: "init"}); err != nil {
			t.Fatal(err)
		}
	}
	return service
}

func TestRoleProfiles(t *testing.T) {
	f := readFixture(t)
	for _, p := range f.Profiles {
		t.Run(p.Name, func(t *testing.T) {
			d := definition(t, f, p.Edit, p.Custom)
			if d.Binding.ModelHash != p.ModelHash {
				t.Fatalf("model hash %s != %s", d.Binding.ModelHash, p.ModelHash)
			}
			r := fixtureRuntime(f)
			south := f.Scope
			south.WorkspaceID = "south"
			api := setup(t, f, d, r, f.Scope, south)
			var expected int64 = 1
			_, err := api.Set(t.Context(), f.Scope, f.Actor, Adjustment{Request: Request{1, "switch"}, Role: "editor", Permission: "document.publish", Enabled: true})
			if p.MayAdjust {
				if err != nil {
					t.Fatal(err)
				}
				expected++
				if !r.tuples[Tuple{User: "workspace:north#r_0", Relation: "ap_0", Object: "workspace:north"}] ||
					r.tuples[Tuple{User: "workspace:south#r_0", Relation: "ap_0", Object: "workspace:south"}] {
					t.Fatal("tuple leaked across workspaces")
				}
			} else if !errors.Is(err, contract.ErrInvalidArgument) {
				t.Fatalf("disabled setting: %v", err)
			}
			receipt, err := api.Create(t.Context(), f.Scope, f.Actor, CustomRole{Request: Request{expected, "role"}, Name: "Reviewer", Permissions: []string{"document.read"}})
			if p.MayCreate {
				if err != nil || receipt.Revision != expected+1 {
					t.Fatalf("creation: %+v %v", receipt, err)
				}
				expected++
			} else if !errors.Is(err, contract.ErrInvalidArgument) {
				t.Fatalf("disabled creation: %v", err)
			}
			confirmations := 0
			for _, audit := range r.audits {
				if audit.Phase == "confirmed" {
					confirmations++
				}
			}
			if confirmations != int(expected+1) {
				t.Fatalf("confirmed audits: %d", confirmations)
			}
		})
	}
}
func TestMembershipTuples(t *testing.T) {
	f := readFixture(t)
	for _, vector := range f.GenerationTuples {
		tuple, err := MembershipTuple(f.Scope, f.Target, vector.Generation)
		if err != nil || tuple != (Tuple{User: f.Target, Relation: "identity", Object: vector.Object}) {
			t.Fatalf("vector %d: %+v %v", vector.Generation, tuple, err)
		}
	}
}
func TestRoleLifecycle(t *testing.T) {
	f := readFixture(t)
	r := fixtureRuntime(f)
	north, south := f.Scope, f.Scope
	south.WorkspaceID = "south"
	api := setup(t, f, definition(t, f, true, true), r, north, south)
	ctx := t.Context()
	actor := f.Actor
	create := CustomRole{Request: Request{1, "reviewer"}, Name: "Reviewer", Permissions: []string{"document.read"}}
	created, err := api.Create(ctx, north, actor, create)
	if err != nil {
		t.Fatal(err)
	}
	if again, err := api.Create(ctx, north, actor, create); err != nil || again != created {
		t.Fatalf("replay: %+v %v", again, err)
	}
	if _, err := api.Create(ctx, north, actor, CustomRole{Request: create.Request, Name: "Another"}); !errors.Is(err, contract.ErrConflict) {
		t.Fatalf("idempotency replacement: %v", err)
	}
	if _, err := api.Assign(ctx, south, actor, Assignment{Retirement{Request{1, "cross"}, created.RoleID}, f.Target}); !errors.Is(err, contract.ErrNotFound) {
		t.Fatalf("cross-tenant assignment: %v", err)
	}
	request := Assignment{Retirement{Request{2, "assign"}, created.RoleID}, f.Target}
	delete(r.roles, "owner")
	if _, err := api.Assign(ctx, north, actor, request); !errors.Is(err, contract.ErrForbidden) {
		t.Fatalf("assignment eligible role: %v", err)
	}
	r.roles["owner"] = true
	self := request
	self.Target = actor
	if _, err := api.Assign(ctx, north, actor, self); !errors.Is(err, contract.ErrForbidden) {
		t.Fatalf("self escalation: %v", err)
	}
	if _, err := api.Assign(ctx, north, actor, request); err != nil {
		t.Fatal(err)
	}
	previous := assignmentTuple(north, created.RoleID, digest(f.Target), 1)
	if !r.tuples[previous] {
		t.Fatal("missing graph assignment")
	}
	r.generation = 2
	if r.tuples[assignmentTuple(north, created.RoleID, digest(f.Target), 2)] {
		t.Fatal("rejoin inherited old assignment")
	}
	if _, err := api.Retire(ctx, north, actor, Retirement{Request{3, "blocked"}, created.RoleID}); !errors.Is(err, contract.ErrConflict) {
		t.Fatalf("retired assigned role: %v", err)
	}
	if _, err := api.Unassign(ctx, north, actor, Assignment{Retirement{Request{3, "unassign"}, created.RoleID}, f.Target}); err != nil {
		t.Fatal(err)
	}
	if _, err := api.Retire(ctx, north, actor, Retirement{Request{4, "retire"}, created.RoleID}); err != nil {
		t.Fatal(err)
	}
	create.Request = Request{5, "recreate"}
	recreated, err := api.Create(ctx, north, actor, create)
	if err != nil || recreated.RoleID == created.RoleID || r.tuples[previous] {
		t.Fatalf("recreated role resurrected grant: %+v %v", recreated, err)
	}
	create.Request = Request{5, "stale"}
	if _, err := api.Create(ctx, north, actor, create); !errors.Is(err, contract.ErrConflict) {
		t.Fatalf("stale revision: %v", err)
	}
}
func TestMutationRecovery(t *testing.T) {
	for _, fault := range []string{"lost-reply", "audit-failed"} {
		t.Run(fault, func(t *testing.T) {
			f := readFixture(t)
			r := fixtureRuntime(f)
			d := definition(t, f, true, true)
			south := f.Scope
			south.WorkspaceID = "south"
			api := setup(t, f, d, r, f.Scope, south)
			r.lost = fault == "lost-reply"
			r.failAudit = fault == "audit-failed"
			change := Adjustment{Request: Request{1, "change"}, Role: "editor", Permission: "document.publish", Enabled: true}
			_, err := api.Set(t.Context(), f.Scope, f.Actor, change)
			var unknown *contract.Error
			if !errors.Is(err, contract.ErrOutcomeUnknown) || !errors.As(err, &unknown) || unknown.OperationID == "" {
				t.Fatalf("uncertain mutation: %v", err)
			}
			restarted := setup(t, f, d, r)
			if _, err := restarted.Read(t.Context(), f.Scope, f.Actor); !errors.Is(err, contract.ErrUnavailable) {
				t.Fatalf("north is not gated: %v", err)
			}
			if _, err := restarted.Read(t.Context(), south, f.Actor); err != nil {
				t.Fatalf("south gated: %v", err)
			}
			if _, err := restarted.Recover(t.Context(), f.Scope, f.Actor, unknown.OperationID, "proof"); !errors.Is(err, contract.ErrUnavailable) {
				t.Fatalf("unverified recovery: %v", err)
			}
			r.lost, r.failAudit, r.quiescent = false, false, true
			receipt, err := restarted.Recover(t.Context(), f.Scope, f.Actor, unknown.OperationID, "proof")
			if err != nil || receipt.Revision != 2 {
				t.Fatalf("confirmed recovery: %+v %v", receipt, err)
			}
			if _, err := restarted.Read(t.Context(), f.Scope, f.Actor); err != nil {
				t.Fatal(err)
			}
			again, err := restarted.Set(t.Context(), f.Scope, f.Actor, change)
			if err != nil || again != receipt {
				t.Fatalf("recovery replay: %+v %v", again, err)
			}
		})
	}
}

func TestPreviewBlockedActivation(t *testing.T) {
	f := readFixture(t)
	r := fixtureRuntime(f)
	old := setup(t, f, definition(t, f, true, true), r, f.Scope)
	created, err := old.Create(t.Context(), f.Scope, f.Actor, CustomRole{Request: Request{1, "create"}, Name: "Reviewer", Permissions: []string{"document.read"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := old.Assign(t.Context(), f.Scope, f.Actor, Assignment{Retirement{Request{2, "assign"}, created.RoleID}, f.Target}); err != nil {
		t.Fatal(err)
	}
	next := setup(t, f, definition(t, f, false, false), r)
	if _, err := next.Read(t.Context(), f.Scope, f.Actor); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("candidate activation: %v", err)
	}
	preview, err := next.Preview(t.Context(), f.Scope, f.Actor)
	if err != nil || preview.Revision != 3 || len(preview.RemovedAdjustments) != 1 || len(preview.AffectedRoles) != 1 ||
		preview.AffectedRoles[0].Assignments != 1 || !slices.Equal(preview.AffectedRoles[0].RemovedPermissions, []string{"document.read"}) {
		t.Fatalf("migration preview: %+v %v", preview, err)
	}
}

func TestRoleMigration(t *testing.T) {
	f := readFixture(t)
	d := definition(t, f, true, true)
	r := fixtureRuntime(f)
	prior := setup(t, f, d, r, f.Scope)
	ctx := t.Context()
	if _, err := prior.Set(ctx, f.Scope, f.Actor, Adjustment{Request: Request{1, "enable"}, Role: "editor", Permission: "document.publish", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	next := definition(t, f, true, true)
	next.Binding.ModelID = "next"
	next.Binding.ManifestVersion = 2
	adjustment := next.Mapping.Adjustments["editor"]["document.publish"]
	adjustment.Relation = "ap_1"
	next.Mapping.Adjustments["editor"]["document.publish"] = adjustment
	seen := []string{}
	apply := r.ports.Apply
	r.ports.Apply = func(ctx context.Context, scope Scope, binding Binding, changes []Change) error {
		seen = append(seen, binding.ModelID)
		return apply(ctx, scope, binding, changes)
	}
	candidate := setup(t, f, next, r)
	request := Migration{Request: Request{2, "migrate"}, Proof: "writers-drained"}
	if _, err := candidate.Migrate(ctx, f.Scope, f.Actor, request); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("unverified migration: %v", err)
	}
	r.quiescent = true
	migrated, err := candidate.Migrate(ctx, f.Scope, f.Actor, request)
	if err != nil || migrated.Revision != 3 {
		t.Fatalf("migration: %+v %v", migrated, err)
	}
	if !slices.Equal(seen, []string{"pinned", "next"}) {
		t.Fatalf("migration ignored original pin: %v", seen)
	}
	result, err := candidate.Read(ctx, f.Scope, f.Actor)
	if err != nil || result.Switches["editor"]["document.publish"] != (Switch{Default: false, Enabled: true, Overridden: true}) {
		t.Fatalf("override lost: %+v %v", result, err)
	}
	if _, err := prior.Read(ctx, f.Scope, f.Actor); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("incompatible pin accepted: %v", err)
	}
}
