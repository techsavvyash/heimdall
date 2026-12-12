package resourcepolicy

import (
	"context"
	"errors"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/policy"
)

var manifest = contract.Manifest{
	Permissions: []string{"expense.read"},
	Roles:       map[string][]string{"owner": {"expense.read"}},
	Resources: map[string]contract.ResourceDefinition{
		"expense": {
			Permissions: map[string][][]string{"read": {{"workspace:expense.read"}}, "update": {{"workspace:expense.read"}}},
			Relations:   map[string]contract.ResourceRelation{"creator": {Kind: "user", Manage: "update"}},
		},
	},
}

func compiled(t *testing.T, permissions map[string]policy.Expression) *policy.Compiled {
	t.Helper()
	active, err := policy.Compile(policy.Document{
		SchemaVersion: 1,
		Attributes: map[string]policy.AttributeDeclaration{
			"actor.limit":     {Type: policy.ScalarType(policy.Integer), Source: policy.Resolver},
			"resource.amount": {Type: policy.ScalarType(policy.Integer), Source: policy.PerCall},
		},
		Permissions: permissions,
	}, policy.Declarations{
		Actions: []string{"read", "update", "extra"}, WorkspacePermissions: []string{"expense.read", "expense.extra"},
		Roles: []string{"owner", "unauthorized"}, Relations: []string{"creator", "other"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return active
}

func TestActivationUsesActualResourceDeclarations(t *testing.T) {
	read := policy.Workspace("expense.read")
	update := policy.Role("owner")
	for _, invalid := range []struct {
		kind        string
		permissions map[string]policy.Expression
	}{
		{"unknown", map[string]policy.Expression{"read": read, "update": update}},
		{"expense", map[string]policy.Expression{"read": read}},
		{"expense", map[string]policy.Expression{"read": read, "update": update, "extra": update}},
		{"expense", map[string]policy.Expression{"read": policy.Workspace("expense.extra"), "update": update}},
		{"expense", map[string]policy.Expression{"read": read, "update": policy.Role("unauthorized")}},
		{"expense", map[string]policy.Expression{"read": read, "update": policy.Relation("other")}},
	} {
		options := map[string]Options{invalid.kind: {Policy: compiled(t, invalid.permissions)}}
		if got, err := New(manifest, options); got != nil || !errors.Is(err, contract.ErrInvalidArgument) {
			t.Errorf("incompatible activation returned %v, %v", got, err)
		}
	}
	model := compiled(t, map[string]policy.Expression{"read": read, "update": update})
	for _, path := range []string{"actor.unknown", "resource.amount"} {
		options := map[string]Options{"expense": {Policy: model, Resolvers: map[string]policy.AttributeResolver{path: limit(1)}}}
		if got, err := New(manifest, options); got != nil || !errors.Is(err, contract.ErrInvalidArgument) {
			t.Errorf("incompatible resolver returned %v, %v", got, err)
		}
	}
}

func limit(value int) policy.AttributeResolver {
	return func(context.Context, policy.Lookup) (policy.Observation, error) {
		return policy.Observation{Value: value}, nil
	}
}

func TestResourceRegistryPinsOptionsAndScope(t *testing.T) {
	model := compiled(t, map[string]policy.Expression{
		"read":   policy.Equal(policy.ActorAttributes.Integer("limit"), policy.Literal(policy.ScalarType(policy.Integer), 10)),
		"update": policy.Role("owner"),
	})
	resolvers := map[string]policy.AttributeResolver{"actor.limit": limit(25)}
	options := map[string]Options{"expense": {Policy: model, Resolvers: resolvers}}
	registry, err := New(manifest, options)
	if err != nil {
		t.Fatal(err)
	}
	resolvers["actor.limit"] = limit(10)
	delete(options, "expense")
	expense := registry.For("expense")
	if expense == nil || registry.For("missing") != nil || expense.Digest() != model.Digest() {
		t.Fatal("registered policies changed after activation")
	}
	subject := policy.Subject{Kind: "human", ID: "principal"}
	input := policy.Evaluation{
		Actor: subject, Authority: subject,
		Scope:     policy.Scope{ProductID: "ledger", Environment: "test", WorkspaceID: "west", ResourceType: "expense", ResourceID: "id"},
		Resolvers: resolvers,
	}
	decision, err := expense.Evaluate(context.Background(), "read", input)
	if err != nil || decision.Allowed || decision.PolicyDigest != model.Digest() || len(decision.BindingDigest) != 64 {
		t.Errorf("unexpected pinned decision: %+v, %v", decision, err)
	}
	input.Scope.ResourceType = "other"
	if decision, err := expense.Evaluate(context.Background(), "read", input); decision.Allowed || !errors.Is(err, contract.ErrInvalidArgument) {
		t.Errorf("different resource returned %+v, %v", decision, err)
	}
}
