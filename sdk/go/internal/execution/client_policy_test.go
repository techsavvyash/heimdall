package execution

import (
	"encoding/json"
	"errors"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"os"
	"slices"
	"testing"
)

func TestClientPolicy(t *testing.T) {
	data, err := os.ReadFile("../../../../contracts/fixtures/execution-clients.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Scope    Scope
		Clients  []ClientPolicy
		Bindings []struct {
			Name, Digest string
			Assignment   Assignment
		}
		Rejected [][]ClientPolicy
	}
	if err := json.Unmarshal(data, &fixture); err != nil || len(fixture.Bindings) == 0 || len(fixture.Rejected) == 0 {
		t.Fatal("fixture", err)
	}
	known := func(p, k string) bool {
		return k == "" && slices.Contains([]string{"read", "can.delegate", "can.request"}, p) || k == "file" && p == "read"
	}
	r, err := NewRegistry(fixture.Clients, known)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range fixture.Bindings {
		t.Run(tc.Name, func(t *testing.T) {
			digest, err := fixture.Scope.BindProof(r, tc.Assignment, 500)
			if digest != tc.Digest || (tc.Digest == "" && !errors.Is(err, contract.ErrUnauthenticated)) || (tc.Digest != "" && err != nil) {
				t.Fatal("proof mismatch", err, digest)
			}
		})
	}
	for i, bad := range fixture.Rejected {
		if _, err := NewRegistry(bad, known); !errors.Is(err, contract.ErrInvalidArgument) {
			t.Fatalf("accepted case %d", i)
		}
	}
	fixture.Clients[0].Permissions[0].DelegateWith = "can.request"
	rule, allowed := r.Rule("tool", "read", "file")
	if !allowed || rule.DelegateWith != "can.delegate" || !slices.Equal(r.ClientsFor("agent"), []string{"tool"}) {
		t.Fatal("unbound client")
	}
	if _, allowed := r.Rule("tool", "read", ""); allowed {
		t.Fatal("workspace alias")
	}
	controls, err := NewRegistry([]ClientPolicy{{ClientID: "reader", Principals: []string{"human"}, Modes: []string{"independent"}, AllGranted: true, Administration: []string{"roles.list", "role_policy.read", "resource.grant"}}}, known)
	if err != nil || !controls.Control("reader", "role_policy.read") || !controls.Control("reader", "resource.grant") {
		t.Fatal(err)
	}
	for _, action := range []string{"role_policy.set", "role_policy.migrate", "resource.revoke", "resource.recover"} {
		if controls.Control("reader", action) {
			t.Fatal("inferred administrative rights", action)
		}
	}
	if r.Control("tool", "membership.list") || !r.Control("web@product", "membership.list") || r.Control("web@product", "membership.assign_roles") {
		t.Fatal("unexpected admin permissions")
	}
	if _, ok := r.Rule("web@product", "unregistered", ""); ok {
		t.Fatal("unknown permission admitted")
	}
}
