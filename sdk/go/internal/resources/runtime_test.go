package resources

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type fixture struct {
	Scope             Scope
	Resource          Incarnation
	Definition        Definition
	Creator, Assignee string
	ExpiresAt         int64
	Checks            []struct {
		Name, Relation, Actor string
		Now, Generation       int64
		Allowed, Historical   bool
	}
	Encodings struct {
		OperationKey, OperationID, RequestDigest, LayoutPin, OperationPin, Object, HistoryObject, AssigneeGeneration string
	}
}

func loadFixture(t *testing.T) fixture {
	t.Helper()
	raw, err := os.ReadFile("../../../../contracts/fixtures/resource-runtime.json")
	if err != nil {
		t.Fatal(err)
	}
	var f fixture
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f fixture) grant() Mutation {
	return Mutation{
		Kind: Grant, Incarnation: f.Resource.Incarnation, Actor: f.Creator, Relation: "editor", Target: f.Assignee,
		IdempotencyKey: f.Encodings.OperationKey, ExpiresAt: &f.ExpiresAt,
	}
}

func TestPortableEncodings(t *testing.T) {
	f := loadFixture(t)
	op := operationKey(f.Scope, f.grant())
	layout := layoutPin(f.Scope, f.Resource.WorkspaceID, f.Definition)
	bound := operationPin(f.Scope, layout)
	for _, c := range []struct{ name, got, want string }{
		{"operation", op, f.Encodings.OperationID},
		{"request", requestDigest(op, f.Resource.ResourceRef, f.grant(), bound), f.Encodings.RequestDigest},
		{"layout", layout, f.Encodings.LayoutPin},
		{"operation pin", bound, f.Encodings.OperationPin},
		{"object", object(f.Scope, f.Resource, f.Definition.GraphType, false), f.Encodings.Object},
		{"history", object(f.Scope, f.Resource, f.Definition.GraphType, true), f.Encodings.HistoryObject},
		{"generation", generationSubject(f.Scope, f.Resource.WorkspaceID, f.Assignee, 1), f.Encodings.AssigneeGeneration},
	} {
		if c.got != c.want {
			t.Errorf("%s = %q, want %q", c.name, c.got, c.want)
		}
	}
}

type memoryGraph struct {
	tuples    map[Tuple]bool
	loseReply bool
}

func (m *memoryGraph) graph(f fixture) Graph {
	return Graph{
		Has: func(_ context.Context, tuple Tuple) (bool, error) { return m.tuples[tuple], nil },
		Check: func(_ context.Context, tuple Tuple) (bool, error) {
			return tuple.User == f.Creator || tuple.User == f.Assignee, nil
		},
		Write: func(_ context.Context, writes, deletes []Tuple) error {
			for _, tuple := range writes {
				m.tuples[tuple] = true
			}
			for _, tuple := range deletes {
				delete(m.tuples, tuple)
			}
			if m.loseReply {
				return errors.New("test graph write lost its reply")
			}
			return nil
		},
	}
}

type seededStore struct {
	Store
	row         incarnationRow
	assignments map[string]map[string]bool
	expiry      int64
}

func (s seededStore) gate(context.Context, Scope, string) (*gate, error) {
	return &gate{revision: "1", lifecycle: "active"}, nil
}
func (s seededStore) incarnation(context.Context, Scope, Incarnation) (*incarnationRow, error) {
	return &s.row, nil
}
func (s seededStore) assignment(_ context.Context, _ Scope, _ Incarnation, relation, subject string) (*assignmentRow, error) {
	if s.assignments[relation][subject] {
		return &assignmentRow{expiresAt: &s.expiry}, nil
	}
	return nil, nil
}

func testOptions(f fixture, store Store, graph Graph) Options {
	return Options{
		Scope: f.Scope, Store: store, Graph: graph,
		Lookup:     func(context.Context, ResourceRef) (string, error) { return f.Resource.Incarnation, nil },
		Definition: func(string) (Definition, bool) { return f.Definition, true },
		Generation: func(context.Context, string, string) (int64, error) { return 1, nil },
		Member:     func(context.Context, string, string) (bool, error) { return true, nil },
		Authorize:  func(context.Context, Command) (bool, error) { return true, nil },
		Audit:      func(context.Context, MutationAudit) error { return nil },
		VerifyQuiescence: func(context.Context, RecoveryContext, string) (bool, error) {
			return false, nil
		},
	}
}

func TestRelationshipReadback(t *testing.T) {
	f := loadFixture(t)
	ctx := t.Context()
	ref := f.Resource
	assignee := generationSubject(f.Scope, ref.WorkspaceID, f.Assignee, 1)
	creator := generationSubject(f.Scope, ref.WorkspaceID, f.Creator, 1)
	inherited := workspaceMembers(ref.WorkspaceID)
	authorEdge := author(f.Scope, ref, f.Definition, f.Creator)
	assigneeEdge := edge(f.Scope, ref, f.Definition, "editor", assignee)
	graph := &memoryGraph{tuples: map[Tuple]bool{
		parent(f.Scope, ref, f.Definition): true,
		authorEdge:                         true,
		assigneeEdge:                       true,
		edge(f.Scope, ref, f.Definition, "creator", creator):    true,
		edge(f.Scope, ref, f.Definition, "reviewer", inherited): true,
	}}
	store := seededStore{
		row: incarnationRow{pin: layoutPin(f.Scope, ref.WorkspaceID, f.Definition), creator: f.Creator},
		assignments: map[string]map[string]bool{
			"creator": {creator: true}, "editor": {assignee: true}, "reviewer": {inherited: true},
		},
		expiry: f.ExpiresAt,
	}
	for _, c := range f.Checks {
		t.Run(c.Name, func(t *testing.T) {
			options := testOptions(f, store, graph.graph(f))
			options.Now = func() time.Time { return time.UnixMilli(c.Now) }
			runtime, err := NewRuntime(options)
			if err != nil {
				t.Fatal(err)
			}
			user := f.Assignee
			if c.Actor == "creator" {
				user = f.Creator
			}
			got, err := runtime.Evaluate(ctx, ref.ResourceRef, func(consult Consult) (bool, error) {
				return consult.Relation(c.Relation, user, c.Generation, c.Historical)
			})
			if got != c.Allowed || err != nil {
				t.Fatalf("decision = %v, err = %v, want %v", got, err, c.Allowed)
			}
		})
	}

	upgraded := upgradedScope(f.Scope)
	for _, variant := range []string{"policy-only", "creator", "store", "assignment", "kind"} {
		t.Run(variant, func(t *testing.T) {
			def := f.Definition
			def.Relations = maps.Clone(def.Relations)
			relation := def.Relations["editor"]
			relation.Manage = "publish"
			scope := upgraded
			switch variant {
			case "creator":
				def.CreatorRelation = "editor"
			case "store":
				scope.StoreID = "different-store"
			case "assignment":
				relation.Assignment = "r_5"
			case "kind":
				relation.Kind = "workspace_members"
			}
			def.Relations["editor"] = relation
			options := testOptions(f, store, graph.graph(f))
			options.Scope = scope
			options.Definition = func(string) (Definition, bool) { return def, true }
			options.Now = func() time.Time { return time.UnixMilli(f.ExpiresAt - 1) }
			runtime, err := NewRuntime(options)
			if err != nil {
				t.Fatal(err)
			}
			ok, err := runtime.Evaluate(ctx, ref.ResourceRef, func(consult Consult) (bool, error) {
				return consult.Relation("editor", f.Assignee, 1, false)
			})
			if variant == "policy-only" {
				if !ok || err != nil {
					t.Fatalf("compatible layout decision = %v, %v", ok, err)
				}
			} else if ok || !errors.Is(err, contract.ErrUnavailable) {
				t.Fatalf("different layout decision = %v, %v", ok, err)
			}
		})
	}

	options := testOptions(f, store, graph.graph(f))
	options.Now = func() time.Time { return time.UnixMilli(f.ExpiresAt - 1) }
	runtime, err := NewRuntime(options)
	if err != nil {
		t.Fatal(err)
	}
	delete(graph.tuples, assigneeEdge)
	ok, err := runtime.Evaluate(ctx, ref.ResourceRef, func(consult Consult) (bool, error) {
		return consult.Relation("editor", f.Assignee, 1, false)
	})
	if ok || err != nil {
		t.Fatalf("missing graph assignment = %v, %v", ok, err)
	}
	delete(graph.tuples, authorEdge)
	ok, err = runtime.Evaluate(ctx, ref.ResourceRef, func(consult Consult) (bool, error) {
		present, err := consult.Relation("creator", f.Assignee, 1, true)
		return !present, err
	})
	if ok || !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("missing historical author = %v, %v", ok, err)
	}
}

func upgradedScope(scope Scope) Scope {
	scope.ModelID = "new-model"
	scope.ModelHash = strings.Repeat("b", 64)
	scope.ManifestVersion++
	scope.PolicyRevision = "v2"
	return scope
}

func TestPostgresRecoveryAndRetirement(t *testing.T) {
	dsn := os.Getenv("HEIMDALL_TEST_RESOURCE_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires the managed generation and resource schema in an isolated test database")
	}
	ctx := t.Context()
	f := loadFixture(t)
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	setUpPostgresFixture(t, ctx, db, &f)

	store, err := NewStore(db)
	if err != nil {
		t.Fatal(err)
	}
	graph := &memoryGraph{tuples: make(map[Tuple]bool)}
	options := testOptions(f, store, graph.graph(f))
	options.Now = func() time.Time { return time.UnixMilli(50) }
	current := f.Resource.Incarnation
	options.Lookup = func(context.Context, ResourceRef) (string, error) { return current, nil }
	proven := false
	options.VerifyQuiescence = func(_ context.Context, c RecoveryContext, proof string) (bool, error) {
		if c.Scope != f.Scope || c.Resource != f.Resource || !revision(c.GateRevision) ||
			c.OperationID != operationKey(f.Scope, f.grant()) || proof != "proof" || c.Operator != f.Creator {
			t.Errorf("invalid proof scope: %+v", c)
			return false, nil
		}
		return proven, nil
	}
	auditAvailable := true
	var auditedRecovery bool
	options.Audit = func(_ context.Context, event MutationAudit) error {
		if event.Stage == "recovery" {
			if !auditAvailable {
				return errors.New("test audit failed")
			}
			auditedRecovery = event.OperationID == operationKey(f.Scope, f.grant()) && event.Status == "confirmed"
		}
		return nil
	}
	runtime, err := NewRuntime(options)
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.Ready(ctx); err != nil {
		t.Fatal(err)
	}
	create := Mutation{Kind: Initialize, Incarnation: current, Actor: f.Creator, IdempotencyKey: "create"}
	ref := f.Resource.ResourceRef
	if _, err := runtime.Mutate(ctx, ref, create); err != nil {
		t.Fatal(err)
	}
	resolved, err := runtime.Resolve(ctx, ref.WorkspaceID, ref.Type, current)
	if err != nil || resolved == nil || *resolved != ref {
		t.Fatalf("resource resolution = %+v, %v", resolved, err)
	}
	current = "external-reuse"
	resolved, err = runtime.Resolve(ctx, ref.WorkspaceID, ref.Type, create.Incarnation)
	if err != nil || resolved != nil {
		t.Fatalf("business lookup changed without SDK retirement: resolved = %+v, %v", resolved, err)
	}
	current = create.Incarnation
	duplicate := ResourceRef{WorkspaceID: ref.WorkspaceID, Type: ref.Type, ID: "duplicate"}
	create.IdempotencyKey = "duplicate"
	if _, err := runtime.Mutate(ctx, duplicate, create); !errors.Is(err, contract.ErrConflict) {
		t.Fatalf("duplicate immutable incarnation = %v", err)
	}
	south := ResourceRef{WorkspaceID: "south", Type: ref.Type, ID: ref.ID}
	create.IdempotencyKey = "create-south"
	if _, err := runtime.Mutate(ctx, south, create); err != nil {
		t.Fatal(err)
	}
	graph.loseReply = true
	id := operationKey(f.Scope, f.grant())
	if _, err := runtime.Mutate(ctx, ref, f.grant()); !errors.Is(err, contract.ErrOutcomeUnknown) {
		t.Fatalf("lost reply = %v", err)
	} else if operation := err.(*contract.Error).OperationID; operation != id {
		t.Fatalf("wrong operation ID %q", operation)
	}
	graph.loseReply = false
	runtime, err = NewRuntime(options)
	if err != nil {
		t.Fatal(err)
	}
	check := func(ref ResourceRef) (bool, error) {
		return runtime.Evaluate(ctx, ref, func(consult Consult) (bool, error) {
			return consult.Relation("creator", f.Creator, 1, false)
		})
	}
	if ok, err := check(ref); ok || !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("blocked workspace decision = %v, %v", ok, err)
	}
	if ok, err := check(south); !ok || err != nil {
		t.Fatalf("unrelated workspace decision = %v, %v", ok, err)
	}
	if _, err := runtime.Recover(ctx, ref.WorkspaceID, id, f.Creator, "proof"); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("matching graph reopened without proof: %v", err)
	}
	upgradedOptions := options
	upgradedOptions.Scope = upgradedScope(f.Scope)
	upgraded, err := NewRuntime(upgradedOptions)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := upgraded.Recover(ctx, ref.WorkspaceID, id, f.Creator, "proof"); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("a different model recovered an operation: %v", err)
	}
	if _, err := runtime.Recover(ctx, south.WorkspaceID, id, f.Creator, "proof"); !errors.Is(err, contract.ErrNotFound) {
		t.Fatalf("operation was visible in an unrelated workspace: %v", err)
	}
	proven = true
	auditAvailable = false
	if _, err := runtime.Recover(ctx, ref.WorkspaceID, id, f.Creator, "proof"); !errors.Is(err, contract.ErrAuditUnavailable) {
		t.Fatalf("recovery ignored unavailable audit: %v", err)
	}
	if ok, err := check(ref); ok || !errors.Is(err, contract.ErrUnavailable) {
		t.Fatalf("workspace reopened without audit: %v, %v", ok, err)
	}
	auditAvailable = true
	recovered, err := runtime.Recover(ctx, ref.WorkspaceID, id, f.Creator, "proof")
	if err != nil || recovered.OperationID != id || recovered.Status != "confirmed" || !auditedRecovery {
		t.Fatalf("recovery result = %+v err = %v, audited = %v", recovered, err, auditedRecovery)
	}
	replay, err := runtime.Mutate(ctx, ref, f.grant())
	if replay != recovered || err != nil {
		t.Fatalf("replay = %+v err = %v", replay, err)
	}
	if _, err := upgraded.Mutate(ctx, ref, f.grant()); !errors.Is(err, contract.ErrConflict) {
		t.Fatalf("a different model replayed an operation: %v", err)
	}
	if allowed, err := upgraded.Evaluate(ctx, ref, func(consult Consult) (bool, error) {
		return consult.Relation("editor", f.Assignee, 1, false)
	}); !allowed || err != nil {
		t.Fatalf("updated model lost the original grant: %t, %v", allowed, err)
	}
	if _, err := upgraded.Mutate(ctx, ref, Mutation{Kind: Retire, Actor: f.Creator, IdempotencyKey: "retire", Incarnation: current}); err != nil {
		t.Fatal(err)
	}
	if ok, err := check(ref); ok || err != nil {
		t.Fatalf("retired resource decision = %v,%v", ok, err)
	}
	resolved, err = runtime.Resolve(ctx, ref.WorkspaceID, ref.Type, current)
	if err != nil || resolved != nil {
		t.Fatalf("retired incarnation resolved = %+v, %v", resolved, err)
	}
	current = "created-2"
	create.IdempotencyKey, create.Incarnation = "create-again", current
	if _, err := runtime.Mutate(ctx, ref, create); err != nil {
		t.Fatal(err)
	}
	inherited, err := runtime.Evaluate(ctx, ref, func(consult Consult) (bool, error) {
		return consult.Relation("editor", f.Assignee, 1, false)
	})
	if inherited || err != nil {
		t.Fatalf("new incarnation inherited old grants: %v, %v", inherited, err)
	}
}

func setUpPostgresFixture(t *testing.T, ctx context.Context, db *sql.DB, f *fixture) {
	t.Helper()
	var namespace [12]byte
	if _, err := rand.Read(namespace[:]); err != nil {
		t.Fatal(err)
	}
	f.Scope.ProductID = "resources-go-" + hex.EncodeToString(namespace[:])
	for _, tenant := range []string{f.Resource.WorkspaceID, "south"} {
		_, err := db.ExecContext(ctx, `INSERT INTO heimdall_managed.workspaces
          (product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at)
          VALUES ($1,$2,$3,$3,'active',false,1,1)`, f.Scope.ProductID, f.Scope.Environment, tenant)
		if err != nil {
			t.Fatal(err)
		}
		for _, user := range []string{f.Creator, f.Assignee} {
			_, err := db.ExecContext(ctx, `INSERT INTO heimdall_managed.membership_generations
              (product_id,environment,workspace_id,identity_hash,generation,active)
              VALUES ($1,$2,$3,sha256(convert_to($4,'UTF8')),1,true)`, f.Scope.ProductID, f.Scope.Environment, tenant, user)
			if err != nil {
				t.Fatal(err)
			}
		}
	}
}
