package liveauthority

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
)

var scope = execution.Scope{ProductID: "ledger", Environment: "test", Issuer: "https://issuer.example", Audience: "ledger-api"}
var workspace = delegation.Scope{ProductID: scope.ProductID, Environment: scope.Environment, WorkspaceID: "north"}
var human = delegation.ActorRef{Kind: "human", Issuer: scope.Issuer, Subject: "operator"}
var agent = delegation.ActorRef{Kind: "agent", Issuer: scope.Issuer, Subject: "heimdall_agent_" + strings.Repeat("a", 32)}

type sampleModel struct {
	graph []string
	deny  string
}

func (m *sampleModel) get(user, kind, action string) (bool, error) {
	identity, err := contract.DecodeIdentity(user)
	if err != nil {
		return false, err
	}
	name := "agent"
	if identity.Subject == human.Subject {
		name = "operator"
	}
	key := name + ":" + kind + ":" + action
	m.graph = append(m.graph, key)
	return key != m.deny, nil
}

func (m *sampleModel) CheckMembership(ctx context.Context, user, workspaceID string) (bool, error) {
	return m.Check(ctx, user, workspaceID, "member")
}

func (m *sampleModel) Check(_ context.Context, user, workspaceID, action string) (bool, error) {
	if workspaceID != workspace.WorkspaceID {
		return false, nil
	}
	return m.get(user, "workspace", action)
}

func (m *sampleModel) CheckResource(_ context.Context, user, workspaceID, kind, id, action string) (bool, error) {
	if workspaceID != workspace.WorkspaceID || id != "record" {
		return false, nil
	}
	return m.get(user, kind, action)
}

func testOptions(t *testing.T) (Options, *sampleModel) {
	t.Helper()
	registry, err := execution.NewRegistry([]execution.ClientPolicy{
		{
			ClientID: "issuing", Principals: []string{"human"}, Modes: []string{"independent"},
			Permissions: []execution.ClientRule{
				{Permission: "read"},
				{Permission: "read", ResourceType: "document", DelegateWith: "delegate_read", RequestWith: "request_read", RecipientWith: "receive_read"},
			},
		},
		{
			ClientID: "restricted", Principals: []string{"agent"}, Modes: []string{"delegated", "instructed"},
			Permissions: []execution.ClientRule{{Permission: "read", ResourceType: "document"}},
		},
		{ClientID: "all", Principals: []string{"human"}, Modes: []string{"independent"}, AllGranted: true},
	}, func(action, kind string) bool { return kind == "" || kind == "document" && action == "read" })
	if err != nil {
		t.Fatal(err)
	}
	model := &sampleModel{}
	return Options{
		Scope: scope, DB: new(sql.DB), Registry: registry, Model: model,
		Allows: func(_ context.Context, id string) (bool, error) { return id == workspace.WorkspaceID, nil },
		Active: func(_ context.Context, _ delegation.ActorRef, id string) (bool, error) {
			return id == workspace.WorkspaceID, nil
		},
		ResourceAccess: func(_ context.Context, ws, kind, id string) (bool, error) {
			return ws == workspace.WorkspaceID && kind == "document" && id == "record", nil
		},
	}, model
}

func TestLiveAuthorityFixture(t *testing.T) {
	data, err := os.ReadFile("../../../../contracts/fixtures/live-authority.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Checks []struct {
			Name, Purpose, Client, Actor, Subject, Audience, Target, Deny string
			Initiator, Workspace, Environment                             string
			Allowed, Constrain, DisableResource, Managed, ManagedDeny     bool
			ManagedCalls                                                  int
			Graph                                                         []string
		}
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, c := range fixture.Checks {
		t.Run(c.Name, func(t *testing.T) {
			options, model := testOptions(t)
			model.deny = c.Deny
			if c.DisableResource {
				options.ResourceAccess = nil
			}
			if c.Constrain {
				options.Constrain = func(context.Context, delegation.Scope, delegation.AuthorityCheck) (bool, error) { return false, nil }
			}
			a, err := New(options)
			if err != nil {
				t.Fatal(err)
			}
			check := delegation.AuthorityCheck{
				Purpose: c.Purpose, ClientID: c.Client, Audience: scope.Audience,
				Actor: human, Subject: human, Authority: human, Target: delegation.Target{Permission: "read"},
			}
			if c.Actor == "agent" {
				check.Actor = agent
			}
			if c.Subject == "agent" {
				check.Subject, check.Authority = agent, agent
			}
			if c.Purpose == "delegate" || c.Purpose == "request" {
				recipient := agent
				check.Recipient = &recipient
			}
			if c.Purpose == "request" {
				check.Authority = agent
			}
			if c.Initiator != "" {
				initiator := human
				switch c.Initiator {
				case "foreign":
					initiator.Issuer = "https://foreign.example"
				case "other":
					initiator.Subject = "manager"
				}
				check.Initiator = &initiator
			}
			if c.Audience != "" {
				check.Audience = c.Audience
			}
			if c.Target != "" {
				check.Target.ResourceType, check.Target.ResourceID = "document", "record"
				switch c.Target {
				case "inactive":
					check.Target.ResourceID = "retired"
				case "incarnation":
					check.Target.ResourceID = "incarnation-1"
				}
			}
			legacy, managed := 0, 0
			if c.Managed {
				a.options.ResourceAccess = func(context.Context, string, string, string) (bool, error) {
					legacy++
					return true, nil
				}
				a.options.ManagedResource = func(_ context.Context, workspaceID string, checked delegation.AuthorityCheck) (bool, error) {
					managed++
					expectIdentities := func(left, right *delegation.ActorRef) bool {
						return (left == nil && right == nil) || (left != nil && right != nil && *left == *right)
					}
					if workspaceID != workspace.WorkspaceID || !expectIdentities(checked.Initiator, check.Initiator) ||
						!expectIdentities(checked.Recipient, check.Recipient) {
						t.Fatalf("managed workspace %q or check context %+v is wrong", workspaceID, checked)
					}
					checked.Initiator, checked.Recipient = check.Initiator, check.Recipient
					if checked != check {
						t.Fatalf("managed check %+v, want %+v", checked, check)
					}
					return !c.ManagedDeny, nil
				}
			}
			selected := workspace
			if c.Workspace != "" {
				selected.WorkspaceID = c.Workspace
			}
			if c.Environment != "" {
				selected.Environment = c.Environment
			}
			allowed, err := a.Check(context.Background(), selected, check)
			if err != nil || allowed != c.Allowed || !slices.Equal(model.graph, c.Graph) || managed != c.ManagedCalls || legacy != 0 {
				t.Fatalf("allowed %v, graph %v, managed calls %d, legacy calls %d, error %v", allowed, model.graph, managed, legacy, err)
			}
		})
	}
}

func TestLiveEligibility(t *testing.T) {
	for _, c := range []struct {
		name          string
		actor         delegation.ActorRef
		selected      delegation.Scope
		generations   []int64
		deny          string
		expected      int64
		expectedGraph []string
	}{
		{"agent on graph with primary generation", agent, workspace, []int64{7, 7}, "", 7, []string{"agent:workspace:member"}},
		{"generation changed during graph lookup", human, workspace, []int64{1, 2}, "", 0, []string{"operator:workspace:member"}},
		{"no generation", human, workspace, []int64{0}, "", 0, nil},
		{"graph membership missing", human, workspace, []int64{5}, "operator:workspace:member", 0, []string{"operator:workspace:member"}},
		{"reserved subject under human kind", delegation.ActorRef{Kind: "human", Issuer: scope.Issuer, Subject: agent.Subject}, workspace, nil, "", 0, nil},
		{"foreign issuer", delegation.ActorRef{Kind: "human", Issuer: "https://foreign.example", Subject: human.Subject}, workspace, nil, "", 0, nil},
		{"foreign environment", human, delegation.Scope{ProductID: "ledger", Environment: "other", WorkspaceID: "north"}, nil, "", 0, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			options, model := testOptions(t)
			model.deny = c.deny
			a, err := New(options)
			if err != nil {
				t.Fatal(err)
			}
			wantPrincipal, _ := contract.EncodeIdentity(c.actor.Issuer, c.actor.Subject)
			reads := 0
			a.readGeneration = func(_ context.Context, actual contract.WorkspaceScope, principal string) (int64, error) {
				if reads >= len(c.generations) || actual != contract.WorkspaceScope(workspace) || principal != wantPrincipal {
					t.Fatal("unexpected primary membership read")
				}
				value := c.generations[reads]
				reads++
				return value, nil
			}
			got, err := a.Eligibility(context.Background(), c.selected, c.actor)
			if err != nil || got != c.expected || reads != len(c.generations) || !slices.Equal(model.graph, c.expectedGraph) {
				t.Fatalf("generation %d, reads %d, graph %v, error %v", got, reads, model.graph, err)
			}
		})
	}
}

func TestLiveEligibilityDependencyAndCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	options, model := testOptions(t)
	options.Active = func(context.Context, delegation.ActorRef, string) (bool, error) {
		return false, context.DeadlineExceeded
	}
	a, err := New(options)
	if err != nil {
		t.Fatal(err)
	}
	a.readGeneration = func(context.Context, contract.WorkspaceScope, string) (int64, error) { return 4, nil }
	if got, err := a.Eligibility(ctx, workspace, human); got != 0 || !errors.Is(err, contract.ErrDeadlineExceeded) {
		t.Fatalf("generation %d, error %v", got, err)
	}
	a.options.Active = func(context.Context, delegation.ActorRef, string) (bool, error) {
		cancel()
		return true, nil
	}
	if got, err := a.Eligibility(ctx, workspace, human); got != 0 || !errors.Is(err, contract.ErrCancelled) || len(model.graph) != 0 {
		t.Fatalf("generation %d, error %v, graph %v", got, err, model.graph)
	}
}
