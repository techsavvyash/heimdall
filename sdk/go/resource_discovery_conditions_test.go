package heimdall

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resourcepolicy"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resources"
	"github.com/techsavvyash/heimdall/sdk/go/policy"
)

func TestDiscoveryConditionsUseOneAuditedResourceDecision(t *testing.T) {
	data, err := os.ReadFile("../../contracts/fixtures/resource-discovery-conditions.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Checks []struct {
			Name, Error, Assertion string
			Amount                 *int
			Allowed, Replace       bool
			Failure, Ceiling       bool
			Cancel                 bool
			Lookup, Load, Evaluate int32
		}
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	fixture := newManagedPolicyFixture(t)
	typed, err := policy.ParseJSON([]byte(fixture.OverrideSource), policy.Declarations{
		Actions: []string{"read", "edit", "review"}, WorkspacePermissions: fixture.Manifest.Permissions,
		Roles: slices.Sorted(maps.Keys(fixture.Manifest.Roles)), Relations: []string{"creator", "editor"},
	})
	if err != nil {
		t.Fatal(err)
	}
	policies, err := captureManagedPolicies(fixture.Manifest, map[string]resourcepolicy.Options{"document": {
		Policy: typed, Resolvers: map[string]policy.AttributeResolver{
			"actor.limit": func(context.Context, policy.Lookup) (policy.Observation, error) {
				return policy.Observation{Value: 10000}, nil
			},
		},
	}})
	if err != nil {
		t.Fatal(err)
	}
	for _, vector := range vectors.Checks {
		t.Run(vector.Name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			observedAudits := make([]map[string]any, 0, 2)
			var lookups, loads, evaluations atomic.Int32
			var exactTarget *identity.BusinessTarget
			auth, actor := resourceDiscoveryTestActor(t, fixture, vector.Ceiling, &observedAudits, &exactTarget)
			ref := ResourceRef{WorkspaceID: fixture.WorkspaceID, Type: fixture.Kind, ID: fixture.ID}
			cfg := configuration.Config{ManifestVersion: fixture.Manifest.Version}
			cfg.OpenFGA.ModelID = "pinned"
			byWorkspace := func(_ context.Context, workspace string) (bool, error) { return workspace == ref.WorkspaceID, nil }
			byPermission := func(_ context.Context, _ string, workspace, _ string) (bool, error) {
				return workspace == ref.WorkspaceID, nil
			}
			current := fixture.Incarnation
			evaluator, err := bindManagedPolicyEvaluator(policies, managedPolicyOptions{
				scope: fixture.Scope, allows: byWorkspace,
				model: managedPolicyTestModel{check: byPermission, role: byPermission,
					membership: func(ctx context.Context, _ string, workspace string) (bool, error) {
						return byWorkspace(ctx, workspace)
					}},
				resources: managedPolicyTestResources{
					evaluateFunc: func(_ context.Context, resource resources.ResourceRef, evaluate func(resources.Consult) (bool, error)) (bool, error) {
						evaluations.Add(1)
						if resource != resources.ResourceRef(ref) {
							t.Errorf("resource target changed: %+v", resource)
						}
						return evaluate(resources.Consult{
							Resource:  resources.Incarnation{ResourceRef: resource, Incarnation: current},
							NowMillis: fixture.NowMillis, CreatorRelation: "creator",
							Relation: func(string, string, int64, bool) (bool, error) { return false, nil },
						})
					},
				},
			}, func(context.Context, contract.WorkspaceScope, string) (int64, error) { return 1, nil })
			if err != nil {
				t.Fatal(err)
			}
			records := &recordAccess{
				port: policyAdministration{auth: auth, cfg: cfg}, managed: &ManagedStorage{Allows: byWorkspace},
				activation: &resourceActivation{management: &resourceManagementConfig{
					lookup: func(_ context.Context, resource ResourceRef) (string, error) {
						lookups.Add(1)
						if resource != ref {
							t.Errorf("workspace or resource changed: %+v", resource)
						}
						return current, nil
					},
				}},
				evaluator: evaluator,
			}
			const parent = "discovery-parent"
			decision, err := records.checkWithConditions(ctx, ref, actor, "review", parent, ResourceConditions{}, false,
				func(_ context.Context, record ResourceDiscoveryRecord, verified *Principal) (ResourceConditions, error) {
					loads.Add(1)
					if record.ResourceRef != ref || record.Incarnation != fixture.Incarnation || verified != actor {
						t.Errorf("item loader received different scope or identity: %+v", record)
					}
					if vector.Cancel {
						cancel()
					}
					if vector.Failure {
						return ResourceConditions{}, errors.New("private attribute source response")
					}
					if vector.Replace {
						current = "inc_3"
					}
					amount := 5000
					if vector.Amount != nil {
						amount = *vector.Amount
					}
					return ResourceConditions{
						Incarnation: vector.Assertion,
						Attributes:  Attributes{"resource.amount": amount, "resource.labels": []string{"ready"}},
					}, nil
				})
			if vector.Error != "" {
				if !errors.Is(err, contract.NewError(contract.Code(vector.Error), "")) {
					t.Fatalf("unexpected error %v", err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			if decision.Allowed != vector.Allowed || lookups.Load() != vector.Lookup ||
				loads.Load() != vector.Load || evaluations.Load() != vector.Evaluate {
				t.Fatalf("allowed %t, lookups %d, loads %d, evaluations %d", decision.Allowed, lookups.Load(), loads.Load(), evaluations.Load())
			}
			if vector.Ceiling {
				if exactTarget != nil {
					t.Fatalf("client ceiling reached an exact task target: %+v", exactTarget)
				}
			} else if exactTarget == nil || exactTarget.ResourceID != fixture.Incarnation {
				t.Fatalf("incorrect exact task target: %+v", exactTarget)
			}
			if len(observedAudits) != 2 || observedAudits[0]["outcome"] != "requested" {
				t.Fatalf("expected one requested and one completed item decision: %v", observedAudits)
			}
			outcome := vector.Error
			if outcome == "" {
				outcome = "deny"
				if vector.Allowed {
					outcome = "allow"
				}
			}
			if observedAudits[1]["outcome"] != outcome {
				t.Fatalf("unexpected audit outcome: %+v", observedAudits[1])
			}
			for _, event := range observedAudits {
				attributes, ok := event["attributes"].(map[string]any)
				if event["parentDecisionId"] != parent || event["action"] != "document.review" || !ok || len(attributes) != 0 {
					t.Fatalf("item audit did not preserve the parent or hide the facts: %+v", event)
				}
			}
		})
	}
}

func resourceDiscoveryTestActor(t *testing.T, fixture managedPolicyFixture, ceiling bool, events *[]map[string]any, exact **identity.BusinessTarget) (*auditflow.Authentication, *Principal) {
	t.Helper()
	scope := fixture.Scope
	const client = "discover"
	auth, err := auditflow.NewAuthentication(identity.StatusConfig{
		Config:    identity.Config{Issuer: scope.Issuer, Audience: "api", JWKSURI: scope.Issuer + "/keys", Profile: "production"},
		ProductID: scope.ProductID, Environment: scope.Environment, PolicyVersion: "v1", ClientID: "web",
	}, func(context.Context) (string, error) { return "test", nil },
		identity.Gate{
			Check:      func(context.Context, identity.Identity) (bool, error) { return false, nil },
			Invalidate: func(context.Context, identity.Negative) error { return nil },
		},
		func(_ context.Context, event map[string]any) (contract.AuditReceipt, error) {
			if event["action"] == "document.review" {
				*events = append(*events, event)
			}
			digest, err := contract.AuditDigest(event)
			return contract.AuditReceipt{ProductID: scope.ProductID, Environment: scope.Environment,
				EventID: event["eventId"].(string), RecordedAt: int64(event["recordedAt"].(float64)), PayloadDigest: digest}, err
		}, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	if err := auth.EnableBoundSessions(func(context.Context, string, string, bool) (auditflow.BoundIdentity, error) {
		return auditflow.BoundIdentity{}, ErrUnauthenticated
	}); err != nil {
		t.Fatal(err)
	}
	permission := "review"
	if ceiling {
		permission = "read"
	}
	registry, err := execution.NewRegistry([]execution.ClientPolicy{{
		ClientID: client, Principals: []string{"agent"}, Modes: []string{"delegated"},
		Permissions: []execution.ClientRule{{Permission: permission, ResourceType: fixture.Kind}},
	}}, func(action, kind string) bool { return action == permission && kind == fixture.Kind })
	if err != nil || auth.EnableClients(registry) != nil {
		t.Fatalf("configure discovery client: %v", err)
	}
	actor := execution.Person{Issuer: scope.Issuer, Subject: fixture.Subjects.Actor.ID, Kind: "agent"}
	authority := execution.Person{Issuer: scope.Issuer, Subject: fixture.Subjects.Authority.ID, Kind: "human"}
	principal, err := auth.VerifyExecution(t.Context(), func(context.Context) (identity.ExecutionIdentity, error) {
		audit := map[string]any{
			"workspaceId": fixture.WorkspaceID, "clientId": client, "mode": "delegated",
			"executionDigest": strings.Repeat("a", 64), "workloadDigest": strings.Repeat("b", 64),
			"credentialDigest": strings.Repeat("c", 64), "lineage": []any{strings.Repeat("d", 64)},
			"authority": map[string]any{"kind": "human", "subject": authority.Subject},
		}
		return identity.ExecutionIdentity{
			Actor: actor, ClientID: client, ExpiresAt: time.Now().Add(time.Minute).UnixMilli(), Audit: audit,
			Context:  identity.ExecutionContext{WorkspaceID: fixture.WorkspaceID, Mode: "delegated", Authority: authority},
			Evidence: delegation.ExecutionEvidence{Executor: delegation.ActorRef(actor), ExecutionID: "task"},
			Check:    func(context.Context, string, bool) error { return nil },
			Allows: func(_ context.Context, target identity.BusinessTarget) (bool, error) {
				*exact = &target
				return true, nil
			},
		}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return auth, principal
}
