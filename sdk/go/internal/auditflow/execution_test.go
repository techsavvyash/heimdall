package auditflow

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
	"os"
	"reflect"
	"testing"
	"time"
)

func TestExecutionNeverFallsBack(t *testing.T) {
	data, err := os.ReadFile("../../../../contracts/fixtures/execution-audit.json")
	var fixture struct {
		Cases []struct {
			Name  string
			Actor map[string]any
		}
	}
	if err != nil || json.Unmarshal(data, &fixture) != nil {
		t.Fatal("fixture")
	}
	var actor map[string]any
	for _, c := range fixture.Cases {
		if c.Name == "agent delegated" {
			actor = c.Actor
		}
	}
	issuer := actor["issuer"].(string)
	audit := actor["execution"].(map[string]any)
	client := audit["clientId"].(string)
	var events []map[string]any
	config := identity.StatusConfig{Config: identity.Config{Issuer: issuer, Audience: "api", JWKSURI: issuer + "/keys", Profile: "production"}, ProductID: "ledger", Environment: "production", PolicyVersion: "v1", ClientID: "web"}
	auth, err := NewAuthentication(config, func(context.Context) (string, error) { return "test", nil }, identity.Gate{Check: func(context.Context, identity.Identity) (bool, error) { return false, nil }, Invalidate: func(context.Context, identity.Negative) error { return nil }}, func(_ context.Context, event map[string]any) (contract.AuditReceipt, error) {
		events = append(events, event)
		return receipt(event), nil
	}, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	err = auth.EnableBoundSessions(func(context.Context, string, string, bool) (BoundIdentity, error) {
		t.Error("human fallback")
		return BoundIdentity{}, contract.ErrUnauthenticated
	})
	if err != nil {
		t.Fatal(err)
	}
	registry, err := execution.NewRegistry([]execution.ClientPolicy{{ClientID: client, Principals: []string{"agent"}, Modes: []string{"delegated"}, Permissions: []execution.ClientRule{{Permission: "read"}}}}, func(p, k string) bool { return p == "read" })
	if err != nil || auth.EnableClients(registry) != nil {
		t.Fatal("registry", err)
	}
	revoked := false
	checks := 0
	ctx := context.Background()
	p, err := auth.VerifyExecution(ctx, func(context.Context) (identity.ExecutionIdentity, error) {
		return identity.ExecutionIdentity{Actor: execution.Person{Issuer: issuer, Subject: actor["subject"].(string), Kind: "agent"}, ClientID: client, Context: identity.ExecutionContext{WorkspaceID: "north", Mode: "delegated", Authority: execution.Person{Kind: "human", Issuer: issuer, Subject: "maya"}}, ExpiresAt: time.Now().Add(time.Minute).UnixMilli(), Audit: audit,
			Check: func(context.Context, string, bool) error {
				checks++
				if revoked {
					return contract.ErrUnauthenticated
				}
				return nil
			},
			Allows: func(_ context.Context, target identity.BusinessTarget) (bool, error) {
				return true, nil
			}}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	fallback := func(context.Context) (bool, error) { t.Error("fell back to direct grant"); return true, nil }
	for i, c := range []struct {
		tenant, operation string
		allow             bool
	}{{"north", "read", true}, {"north", "delete", false}, {"south", "read", false}} {
		ok, err := auth.CheckBusiness(ctx, p, c.tenant, c.operation, "model", 1, fallback)
		if err != nil || ok != c.allow || i == 0 && checks != 2 {
			t.Fatal(c, err, checks)
		}
	}
	for _, c := range []struct{ tenant, operation string }{{"north", "membership.add_member"}, {"", "sessions.list"}} {
		if ok, err := auth.CheckPermission(ctx, p, c.tenant, c.operation, "model", 1, fallback); ok || err != nil {
			t.Fatal(c, err)
		}
	}
	revoked = true
	if ok, err := auth.CheckBusiness(ctx, p, "north", "read", "model", 1, fallback); ok || !errors.Is(err, contract.ErrUnauthenticated) {
		t.Fatal("revoked", err)
	}
	if len(events) != 13 {
		t.Fatalf("unexpected event count %d", len(events))
	}
	for i, event := range events {
		if !reflect.DeepEqual(event["actor"], actor) {
			t.Fatalf("actor at %d", i)
		}
		if i >= 4 && i%2 == 0 && event["outcome"] != "deny" {
			t.Fatalf("outcome at %d", i)
		}
	}
}
