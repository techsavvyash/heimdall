package heimdall

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

type guardTestTransport func(*http.Request) (*http.Response, error)

func (f guardTestTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func TestTenantGuardActivationRequiresManagedBoundClientRegistry(t *testing.T) {
	managed := &ManagedStorage{Allows: func(context.Context, string) (bool, error) { return true, nil }}
	tests := []struct {
		name     string
		bound    *boundIdentity
		managed  *ManagedStorage
		registry *execution.Registry
	}{
		{"legacy", nil, managed, &execution.Registry{}},
		{"unmanaged", &boundIdentity{}, nil, &execution.Registry{}},
		{"unregistered clients", &boundIdentity{}, managed, nil},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client := &Client{bound: tt.bound}
			(policyAdministration{}).bindGuard(client, tt.managed, tt.registry, contract.TenantModel{}, nil)
			if client.outboundGuard != nil {
				t.Fatal("guard was enabled for incomplete profile")
			}
			called := false
			operation := Operation[string, string, string]{Action: "report.send",
				Resolve: func(context.Context, string, GuardScope) (GuardResolution[string], error) {
					called = true
					return GuardResolution[string]{}, nil
				},
				RequireAll: func(GuardResolution[string]) []Check { return []Check{{Permission: "report.send"}} },
				Execute: func(context.Context, GuardResolution[string], GuardEvidence) (string, error) {
					called = true
					return "", nil
				},
			}
			if _, err := Guard(client.Tenant("north"), operation)(t.Context(), &Principal{}, "report"); !errors.Is(err, ErrInvalidArgument) || called {
				t.Fatalf("disabled guard invocation = %v, product callback = %v", err, called)
			}
		})
	}
}

func TestTenantGuardRejectsOwnedLegacyPrincipalsAfterActivation(t *testing.T) {
	raw, err := os.ReadFile("../../contracts/fixtures/bound-human.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Issuer, Audience, Subject, ClientID, Access string
		Now                                         int64
		JWKS                                        json.RawMessage
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	old := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = old })
	http.DefaultTransport = guardTestTransport(func(request *http.Request) (*http.Response, error) {
		var body []byte
		switch {
		case strings.HasSuffix(request.URL.Path, "/keys"):
			body = fixture.JWKS
		case strings.HasSuffix(request.URL.Path, "/introspect"):
			body, _ = json.Marshal(map[string]any{"active": true, "iss": fixture.Issuer, "sub": fixture.Subject, "client_id": fixture.ClientID, "aud": fixture.Audience, "exp": fixture.Now/1000 + 3600})
		default:
			body, _ = json.Marshal(map[string]any{"user": map[string]any{"state": "USER_STATE_ACTIVE", "userId": fixture.Subject, "human": map[string]any{}}})
		}
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(string(body)))}, nil
	})
	stamp := func() time.Time { return time.UnixMilli(fixture.Now) }
	auth, err := auditflow.NewAuthentication(identity.StatusConfig{
		Config:    identity.Config{Issuer: fixture.Issuer, Audience: fixture.Audience, JWKSURI: fixture.Issuer + "/keys", Profile: "production"},
		ProductID: "ledger", Environment: "production", ClientID: fixture.ClientID, PolicyVersion: "v1",
	}, func(context.Context) (string, error) { return "credential", nil },
		identity.Gate{Check: func(context.Context, identity.Identity) (bool, error) { return false, nil }, Invalidate: func(context.Context, identity.Negative) error { return nil }},
		func(_ context.Context, event map[string]any) (contract.AuditReceipt, error) {
			digest, err := contract.AuditDigest(event)
			return contract.AuditReceipt{ProductID: "ledger", Environment: "production", EventID: event["eventId"].(string), RecordedAt: int64(event["recordedAt"].(float64)), PayloadDigest: digest}, err
		}, stamp)
	if err != nil {
		t.Fatal(err)
	}
	legacy, err := auth.Verify(t.Context(), fixture.Access, "bearer")
	if err != nil || !auth.Owns(legacy) {
		t.Fatalf("legacy principal: %v", err)
	}
	if err := auth.EnableBoundSessions(func(ctx context.Context, handle, client string, _ bool) (auditflow.BoundIdentity, error) {
		if handle != "session-handle" {
			return auditflow.BoundIdentity{}, ErrUnauthenticated
		}
		principal, err := auth.VerifyClient(ctx, fixture.Access, client)
		return auditflow.BoundIdentity{Principal: principal, Check: func(context.Context, string, bool) error { return nil }}, err
	}); err != nil {
		t.Fatal(err)
	}
	const action = "report.send"
	registry, err := execution.NewRegistry([]execution.ClientPolicy{
		{ClientID: fixture.ClientID, Principals: []string{"human"}, Modes: []string{"independent"}, AllGranted: true},
	}, func(permission, resource string) bool { return permission == action && resource == "" })
	if err != nil {
		t.Fatal(err)
	}
	if err := auth.EnableClients(registry); err != nil {
		t.Fatal(err)
	}
	bound, err := auth.Authenticate(t.Context(), "session-handle", fixture.ClientID, false)
	if err != nil {
		t.Fatal(err)
	}
	gateCalls := 0
	managed := &ManagedStorage{Allows: func(context.Context, string) (bool, error) { gateCalls++; return false, nil }}
	cfg := configuration.Config{ProductID: "ledger", Environment: "production", ManifestVersion: 1}
	cfg.OpenFGA.ModelID = "model"
	client := &Client{bound: &boundIdentity{}}
	(policyAdministration{auth: auth, cfg: cfg}).bindGuard(client, managed, registry, contract.TenantModel{Permissions: map[string]string{action: "p_0"}}, nil)
	called := false
	send := Guard(client.Tenant("north"), Operation[string, string, string]{Action: action,
		Resolve: func(context.Context, string, GuardScope) (GuardResolution[string], error) {
			called = true
			return GuardResolution[string]{}, nil
		},
		RequireAll: func(GuardResolution[string]) []Check { return []Check{{Permission: action}} },
		Execute: func(context.Context, GuardResolution[string], GuardEvidence) (string, error) {
			called = true
			return "", nil
		},
	})
	if _, err := send(t.Context(), legacy, "report"); !errors.Is(err, ErrUnauthenticated) || gateCalls != 0 || called {
		t.Fatalf("legacy invocation: error=%v gate calls=%d entered product=%v", err, gateCalls, called)
	}
	if _, err := send(t.Context(), bound, "report"); !errors.Is(err, ErrForbidden) || gateCalls != 1 || called {
		t.Fatalf("inactive workspace: error=%v gate calls=%d entered product=%v", err, gateCalls, called)
	}
	if who, _, err := verifiedGuardActor(bound); err != nil || who.Actor.Subject != fixture.Subject || who.Mode != "independent" {
		t.Fatalf("bound actor: %+v %v", who, err)
	}
}
