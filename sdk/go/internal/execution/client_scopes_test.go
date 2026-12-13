package execution

import (
	"encoding/json"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"os"
	"slices"
	"testing"
)

func TestClientScopes(t *testing.T) {
	data, err := os.ReadFile("../../../../contracts/fixtures/client-scopes.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Cases []struct {
			Name    string
			Scope   *string
			Granted []string
			Allowed bool
		}
		Malformed     []any
		RejectedRules []string
	}
	if err = json.Unmarshal(data, &f); err != nil || len(f.Cases) == 0 {
		t.Fatal(err)
	}
	p := ClientPolicy{ClientID: "reader", Principals: []string{"human"}, Modes: []string{"independent"}, Permissions: []ClientRule{{Permission: "read", RequiredScope: "report.read"}}}
	compile := func(c ClientPolicy) (*Registry, error) {
		return NewRegistry([]ClientPolicy{c}, func(perm, kind string) bool { return perm == "read" })
	}
	r, err := compile(p)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			introspection := map[string]any{}
			if c.Scope != nil {
				introspection["scope"] = *c.Scope
			}
			scopes, err := contract.GrantedScopes(introspection)
			if err != nil || !slices.Equal(scopes, c.Granted) {
				t.Fatal(scopes, err)
			}
			if _, ok := r.RuleWithScopes("reader", "read", "", scopes); ok != c.Allowed {
				t.Fatal("scope mismatch")
			}
			if _, ok := r.Rule("reader", "read", ""); ok {
				t.Fatal("missing evidence")
			}
			if _, ok := r.RuleWithScopes("reader", "write", "", scopes); ok || r.Control("reader", "membership.assign_roles") {
				t.Fatal("unrelated grant")
			}
		})
	}
	for _, bad := range f.Malformed {
		if _, err := contract.GrantedScopes(map[string]any{"scope": bad}); err != contract.ErrUnavailable {
			t.Fatal("bad evidence", bad)
		}
	}
	for _, bad := range f.RejectedRules {
		p.Permissions[0].RequiredScope = bad
		if _, err := compile(p); err != contract.ErrInvalidArgument {
			t.Fatal("reserved scope", bad)
		}
	}
	p.Permissions[0].RequiredScope = "report.read"
	agent, task, broad := p, p, p
	agent.Principals = []string{"agent"}
	task.Modes = []string{"delegated"}
	broad.AllGranted = true
	for _, invalid := range []ClientPolicy{agent, task, broad} {
		if _, err := compile(invalid); err != contract.ErrInvalidArgument {
			t.Fatal("invalid scope binding")
		}
	}
}
