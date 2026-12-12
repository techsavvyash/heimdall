package heimdall

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resourcepolicy"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resources"
	"github.com/techsavvyash/heimdall/sdk/go/policy"
)

type managedPolicyCase struct {
	Name, Action                                              string
	Typed                                                     bool
	Workspace                                                 []string
	AuthorityEditor, RelationError, ActorCreator, ActorEditor bool
	OldActorEditor, NoCreatorConfig, ResolverError            bool
	ClockOffset                                               int64
	Amount, Limit                                             *int
	MutateAttrs                                               bool
	MissingGeneration, MissingGraph                           string
	NoInitiator, GenerationChanges                            bool
	GenerationOffset                                          int64
	Inactive, Blocked                                         bool
	Target                                                    string
	ChangedIncarnation, MissingResource, ChangedAfterConsult  bool
	Consults                                                  *int
	Resolves                                                  int
	Cancelled, Allow                                          bool
	Error, BindingDigest                                      string
}

type managedPolicyFixture struct {
	Manifest                       contract.Manifest
	OverrideSource                 string
	Scope                          managedPolicyScope
	WorkspaceID, Kind, ID          string
	Incarnation                    string
	Subjects                       managedPolicySubjects
	NowMillis                      int64
	DefaultDigest, TypedDigest     string
	DefaultCombined, TypedCombined string
	Runs                           []managedPolicyCase
}

type managedPolicyTestResources struct {
	evaluateFunc func(context.Context, resources.ResourceRef, func(resources.Consult) (bool, error)) (bool, error)
	resolveFunc  func(context.Context, string, string, string) (*resources.ResourceRef, error)
}

func (r managedPolicyTestResources) evaluate(ctx context.Context, ref resources.ResourceRef, check func(resources.Consult) (bool, error)) (bool, error) {
	return r.evaluateFunc(ctx, ref, check)
}

func (r managedPolicyTestResources) resolve(ctx context.Context, workspaceID, kind, incarnation string) (*resources.ResourceRef, error) {
	return r.resolveFunc(ctx, workspaceID, kind, incarnation)
}

type managedPolicyTestModel struct {
	check      func(context.Context, string, string, string) (bool, error)
	role       func(context.Context, string, string, string) (bool, error)
	membership func(context.Context, string, string) (bool, error)
}

func (m managedPolicyTestModel) Check(ctx context.Context, user, workspaceID, permission string) (bool, error) {
	return m.check(ctx, user, workspaceID, permission)
}

func (m managedPolicyTestModel) CheckRole(ctx context.Context, user, workspaceID, role string) (bool, error) {
	return m.role(ctx, user, workspaceID, role)
}

func (m managedPolicyTestModel) CheckMembership(ctx context.Context, user, workspaceID string) (bool, error) {
	return m.membership(ctx, user, workspaceID)
}

func newManagedPolicyFixture(t *testing.T) managedPolicyFixture {
	t.Helper()
	body, err := os.ReadFile("../../contracts/fixtures/managed-policy.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture managedPolicyFixture
	if err := json.Unmarshal(body, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func TestManagedPolicyParity(t *testing.T) {
	fixture := newManagedPolicyFixture(t)
	fallback, err := captureManagedPolicies(fixture.Manifest, nil)
	if err != nil || fallback.combinedDigest() != fixture.DefaultCombined {
		t.Fatalf("unexpected default policy registry: %v, %v", fallback, err)
	}
	typed, err := policy.ParseJSON([]byte(fixture.OverrideSource), policy.Declarations{
		Actions: []string{"read", "edit", "review"}, WorkspacePermissions: fixture.Manifest.Permissions,
		Roles: slices.Sorted(maps.Keys(fixture.Manifest.Roles)), Relations: []string{"creator", "editor"},
	})
	if err != nil || typed.Digest() != fixture.TypedDigest {
		t.Fatalf("unexpected typed policy: %v, %v", typed, err)
	}

	for _, run := range fixture.Runs {
		t.Run(run.Name, func(t *testing.T) {
			result, err := runManagedPolicy(t, fixture, run, fallback, typed)
			if run.Error != "" {
				if !errors.Is(err, contract.NewError(contract.Code(run.Error), "")) {
					t.Errorf("got %+v, %v, want %s", result, err, run.Error)
				}
				return
			}
			digest := fixture.DefaultDigest
			if run.Typed {
				digest = fixture.TypedDigest
			}
			if err != nil || result.Allowed != run.Allow || result.PolicyDigest != digest {
				t.Errorf("got %+v, %v, want allowed=%v policy=%s", result, err, run.Allow, digest)
			}
			if run.Allow && (result.Incarnation != fixture.Incarnation || len(result.BindingDigest) != 64 ||
				(run.BindingDigest != "" && result.BindingDigest != run.BindingDigest)) {
				t.Errorf("allowed resource binding %+v, want %s/%s", result, fixture.Incarnation, run.BindingDigest)
			}
		})
	}
	first, err := runManagedPolicy(t, fixture, fixture.Runs[0], fallback, typed)
	if err != nil || !first.Allowed {
		t.Fatalf("first generation denied with %v", err)
	}
	rejoined := fixture.Runs[0]
	rejoined.GenerationOffset = 1
	second, err := runManagedPolicy(t, fixture, rejoined, fallback, typed)
	if err != nil || !second.Allowed || first.BindingDigest == second.BindingDigest {
		t.Fatalf("new generation failed to update binding: %+v, %v", second, err)
	}
}

func runManagedPolicy(t *testing.T, fixture managedPolicyFixture, run managedPolicyCase,
	fallback *managedPolicyRegistry, typed *policy.Compiled) (managedPolicyDecision, error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if run.Cancelled {
		cancel()
	}
	subjects := fixture.Subjects
	if run.NoInitiator {
		subjects.Initiator = nil
	}
	roles := map[string]policy.Subject{"actor": fixture.Subjects.Actor, "authority": fixture.Subjects.Authority, "initiator": *fixture.Subjects.Initiator}
	users := make(map[string]string)
	for key, raw := range roles {
		user, err := contract.EncodeIdentity(fixture.Scope.Issuer, raw.ID)
		if err != nil {
			t.Fatal(err)
		}
		users[key] = user
	}
	reads := make(map[string]int)
	knownGen := map[string]int64{"actor": 4, "authority": 9, "initiator": 12}
	generation := func(role string) int64 { return knownGen[role] + run.GenerationOffset }
	ref := resources.ResourceRef{WorkspaceID: fixture.WorkspaceID, Type: fixture.Kind, ID: fixture.ID}
	nowMillis := fixture.NowMillis + run.ClockOffset
	readsOfResource, resolutions, lookupCalls := 0, 0, 0
	var attributes map[string]any
	if run.Typed {
		amount := 5000
		if run.Amount != nil {
			amount = *run.Amount
		}
		attributes = map[string]any{"resource.amount": amount, "resource.labels": []string{"ready"}}
		var err error
		fallback, err = captureManagedPolicies(fixture.Manifest, map[string]resourcepolicy.Options{"document": {
			Policy: typed,
			Resolvers: map[string]policy.AttributeResolver{"actor.limit": func(_ context.Context, lookup policy.Lookup) (policy.Observation, error) {
				lookupCalls++
				if lookup.NowMillis != nowMillis || lookup.Subject != roles["actor"] ||
					lookup.Scope.WorkspaceID != fixture.WorkspaceID || lookup.Scope.ResourceID != fixture.ID ||
					lookup.Scope.ResourceIncarnation != fixture.Incarnation {
					t.Errorf("wrong scoped actor lookup: %+v", lookup)
				}
				if run.ResolverError {
					return policy.Observation{}, ErrUnavailable
				}
				limit := 10000
				if run.Limit != nil {
					limit = *run.Limit
				}
				return policy.Observation{Value: limit}, nil
			}},
		}})
		if err != nil || fallback.combinedDigest() != fixture.TypedCombined {
			t.Fatalf("unexpected typed registry: %v, %v", fallback, err)
		}
	}
	evaluator, err := bindManagedPolicyEvaluator(fallback, managedPolicyOptions{
		scope: fixture.Scope,
		allows: func(_ context.Context, workspaceID string) (bool, error) {
			if workspaceID != fixture.WorkspaceID {
				t.Errorf("wrong workspace %s", workspaceID)
			}
			if run.MutateAttrs {
				attributes["resource.amount"] = 90000
				attributes["resource.labels"].([]string)[0] = "discarded"
			}
			if run.Blocked {
				return false, ErrUnavailable
			}
			return !run.Inactive, nil
		},
		model: managedPolicyTestModel{
			check: func(_ context.Context, user, workspaceID, permission string) (bool, error) {
				if workspaceID != fixture.WorkspaceID || user != users["authority"] {
					t.Errorf("wrong workspace permission binding: %s %s", user, workspaceID)
				}
				return slices.Contains(run.Workspace, permission), nil
			},
			role: func(_ context.Context, user, workspaceID, role string) (bool, error) {
				if workspaceID != fixture.WorkspaceID || user != users["actor"] {
					t.Errorf("wrong role binding: %s %s", user, workspaceID)
				}
				return role == "reviewer", nil
			},
			membership: func(_ context.Context, user, workspaceID string) (bool, error) {
				if workspaceID != fixture.WorkspaceID {
					t.Errorf("wrong membership workspace: %s", workspaceID)
				}
				return user != users[run.MissingGraph], nil
			},
		},
		resources: managedPolicyTestResources{
			resolveFunc: func(_ context.Context, workspaceID, kind, incarnation string) (*resources.ResourceRef, error) {
				resolutions++
				if workspaceID != fixture.WorkspaceID || kind != fixture.Kind || incarnation != fixture.Incarnation {
					t.Errorf("wrong incarnation lookup: %s:%s:%s", workspaceID, kind, incarnation)
				}
				if run.MissingResource {
					return nil, nil
				}
				return &ref, nil
			},
			evaluateFunc: func(operation context.Context, resource resources.ResourceRef, evaluate func(resources.Consult) (bool, error)) (bool, error) {
				readsOfResource++
				if operation != ctx || resource != ref {
					t.Errorf("wrong managed resource reference: %+v", resource)
				}
				incarnation := fixture.Incarnation
				if run.ChangedIncarnation {
					incarnation = "inc_3"
				}
				creator := "creator"
				if run.NoCreatorConfig {
					creator = ""
				}
				allowed, err := evaluate(resources.Consult{
					Resource:  resources.Incarnation{ResourceRef: resource, Incarnation: incarnation},
					NowMillis: nowMillis, CreatorRelation: creator,
					Relation: func(name, user string, lifetime int64, historical bool) (bool, error) {
						selector := "authority"
						if run.Typed {
							selector = "actor"
						}
						if user != users[selector] || lifetime != generation(selector) ||
							historical != (run.Typed && name == "creator" && !run.NoCreatorConfig) {
							t.Errorf("wrong relation binding: %s %s %d historical=%v", name, user, lifetime, historical)
						}
						switch {
						case run.RelationError:
							return false, ErrDeadlineExceeded
						case historical:
							return run.ActorCreator, nil
						case name != "editor":
							return false, nil
						case user == users["authority"]:
							return run.AuthorityEditor, nil
						default:
							return run.ActorEditor || (run.OldActorEditor && lifetime == knownGen["actor"]-1), nil
						}
					},
				})
				return allowed && !run.ChangedAfterConsult, err
			},
		},
	}, func(_ context.Context, scope contract.WorkspaceScope, user string) (int64, error) {
		if scope.ProductID != fixture.Scope.ProductID || scope.Environment != fixture.Scope.Environment || scope.WorkspaceID != fixture.WorkspaceID {
			t.Errorf("wrong membership binding: %+v", scope)
		}
		for role, identity := range users {
			if identity == user {
				reads[role]++
				switch {
				case role == run.MissingGeneration:
					return 0, nil
				case run.GenerationChanges && role == "actor" && reads[role] > 1:
					return generation(role) + 1, nil
				default:
					return generation(role), nil
				}
			}
		}
		return 0, ErrUnavailable
	})
	if err != nil {
		t.Fatal(err)
	}
	target := managedPolicyTarget{ID: fixture.ID}
	switch run.Target {
	case "incarnation":
		target = managedPolicyTarget{Incarnation: fixture.Incarnation}
	case "wrong":
		target.Incarnation = "stale_inc"
	}
	result, err := evaluator.evaluate(ctx, fixture.WorkspaceID, fixture.Kind, target, run.Action, subjects, attributes)
	expected := 1
	if run.Consults != nil {
		expected = *run.Consults
	}
	if readsOfResource != expected || resolutions != run.Resolves {
		t.Errorf("resource consults=%d resolutions=%d, expected %d and %d", readsOfResource, resolutions, expected, run.Resolves)
	}
	if run.Allow {
		if reads["actor"] != 2 || reads["authority"] != 2 || (run.NoInitiator && reads["initiator"] != 0) || (!run.NoInitiator && reads["initiator"] != 2) {
			t.Errorf("membership proof should run before and after allow: %v", reads)
		}
		if run.Typed && lookupCalls != 1 {
			t.Errorf("lookup ran %d times; expected one read", lookupCalls)
		}
	}
	return result, err
}

func TestManagedDefaultSupportsV1MaximumMatrixAndGrouping(t *testing.T) {
	fixture := newManagedPolicyFixture(t)
	edit := fixture.Manifest.Resources["document"].Permissions["edit"]
	slices.Reverse(edit)
	for _, terms := range edit {
		slices.Reverse(terms)
	}
	reordered, err := captureManagedPolicies(fixture.Manifest, nil)
	if err != nil || reordered.combinedDigest() != fixture.DefaultCombined {
		t.Errorf("matrix ordering changed the authorization revision: %v, %v", reordered, err)
	}
	large := fixture.Manifest
	large.Permissions = make([]string, 0, 128)
	groups := make([][]string, 16)
	for i := range groups {
		for j := range 8 {
			name := fmt.Sprintf("doc.p%d%s", i*8+j, strings.Repeat("x", 116))
			large.Permissions = append(large.Permissions, name)
			groups[i] = append(groups[i], "workspace:"+name)
		}
	}
	actions := make(map[string][][]string, 32)
	for i := range 32 {
		actions[fmt.Sprintf("action_%d", i)] = groups
	}
	large.Roles = map[string][]string{"owner": large.Permissions}
	large.Resources = map[string]contract.ResourceDefinition{"document": {Permissions: actions}}
	pinned, err := contract.CompileTenantModel(large, contract.Binding{
		ProductID: large.ProductID, ManifestVersion: large.Version, ClientKey: "web",
	})
	if err != nil || pinned.Resources["document"].Permissions["action_31"] == "" {
		t.Fatalf("v1 compiler rejected the maximum matrix: %v", err)
	}
	registry, err := captureManagedPolicies(large, nil)
	if err != nil || len(registry.digest("document", "action_31")) != 64 {
		t.Errorf("maximum valid v1 matrix failed: %v", err)
	}
}
