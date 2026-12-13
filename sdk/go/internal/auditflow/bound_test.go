package auditflow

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

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

func TestLiveBoundDecisions(t *testing.T) {
	data, e := os.ReadFile("../../../../contracts/fixtures/bound-human.json")
	var f struct {
		Issuer, Subject, Audience, Access, ClientID string
		Now                                         int64
		JWKS                                        json.RawMessage
	}
	if e != nil || json.Unmarshal(data, &f) != nil {
		t.Fatal("fixture")
	}
	old := http.DefaultTransport
	defer func() { http.DefaultTransport = old }()
	http.DefaultTransport = authTransport(func(r *http.Request) (*http.Response, error) {
		var body []byte
		switch {
		case strings.HasSuffix(r.URL.Path, "/keys"):
			body = f.JWKS
		case strings.HasSuffix(r.URL.Path, "/introspect"):
			body, _ = json.Marshal(map[string]any{"active": true, "iss": f.Issuer, "sub": f.Subject, "client_id": f.ClientID, "aud": f.Audience, "exp": f.Now/1000 + 3600})
		default:
			body = []byte(`{"user":{"state":"USER_STATE_ACTIVE","userId":"alex-42","human":{}}}`)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(body))), Header: make(http.Header)}, nil
	})
	var events []map[string]any
	config := identity.StatusConfig{Config: identity.Config{Issuer: f.Issuer, Audience: f.Audience, JWKSURI: f.Issuer + "/keys", Profile: "production"}, ProductID: "ledger", Environment: "production", PolicyVersion: "v1", ClientID: "confidential-web"}
	policy := TenantSSOPolicy{"org", "corp", "revision", "saml", 60000}
	auth, e := NewAuthentication(config, func(context.Context) (string, error) { return "test", nil }, identity.Gate{Check: func(context.Context, identity.Identity) (bool, error) { return false, nil }, Invalidate: func(context.Context, identity.Negative) error { return nil }},
		func(_ context.Context, event map[string]any) (contract.AuditReceipt, error) {
			events = append(events, event)
			return receipt(event), nil
		},
		func() time.Time { return time.UnixMilli(f.Now) },
		func(_ context.Context, tenant string) (*TenantSSOPolicy, error) {
			if tenant == "north" {
				return &policy, nil
			}
			return nil, nil
		})
	if e != nil {
		t.Fatal(e)
	}
	var calls []string
	var failure error
	e = auth.EnableBoundSessions(func(ctx context.Context, handle, clientID string, activity bool) (BoundIdentity, error) {
		if handle != "session-handle" {
			return BoundIdentity{}, contract.ErrUnauthenticated
		}
		p, e := auth.VerifyClient(ctx, f.Access, clientID)
		if e != nil {
			return BoundIdentity{}, e
		}
		if auth.Owns(p) {
			t.Error("unbound identity exposed")
		}
		evidence := contract.EnterpriseEvidence{EnterpriseScope: contract.EnterpriseScope{ProductID: "ledger", Environment: "production", Issuer: f.Issuer, Subject: f.Subject, ClientID: f.ClientID, TenantID: "north", OrganizationID: "org", ProviderID: "corp", PolicyVersion: "revision", Protocol: "saml"}, UpstreamSubject: "user", ProviderSessionID: "sid", AuthTime: f.Now, VerifiedAt: f.Now}
		return BoundIdentity{Principal: p, Enterprise: &evidence, Check: func(_ context.Context, workspace string, authorized bool) error {
			if authorized && activity {
				workspace += "+"
			}
			calls = append(calls, workspace)
			return failure
		}}, nil
	})
	if e != nil {
		t.Fatal(e)
	}
	ctx := context.Background()
	if _, e := auth.Verify(ctx, f.Access, "bearer"); !errors.Is(e, contract.ErrUnauthenticated) {
		t.Fatal("unbound bearer", e)
	}
	if _, e := auth.VerifyMembershipOperator(ctx, f.Access); !errors.Is(e, contract.ErrUnauthenticated) {
		t.Fatal("unbound operator", e)
	}
	p, e := auth.Authenticate(ctx, "session-handle", f.ClientID, true)
	if e != nil {
		t.Fatal(e)
	}
	evaluations := 0
	decide := func(tenant string) (bool, error) {
		return auth.CheckPermission(ctx, p, tenant, "workspace.member", "model", 1, func(context.Context) (bool, error) { evaluations++; return true, nil })
	}
	if allowed, e := decide("north"); e != nil || !allowed {
		t.Fatal("valid", e)
	}
	failure = contract.ErrUnavailable
	if allowed, e := decide("south"); allowed || !errors.Is(e, failure) {
		t.Fatal("outage", e)
	}
	failure = contract.ErrUnauthenticated
	if allowed, e := decide("north"); allowed || !errors.Is(e, failure) {
		t.Fatal("revoked", e)
	}
	if strings.Join(calls, ",") != "north,north+,south,north" || evaluations != 1 {
		t.Fatal(calls, evaluations)
	}
	rows, _ := json.Marshal(events)
	if strings.Contains(string(rows), "session-handle") || strings.Contains(string(rows), f.Access) || strings.Count(string(rows), "heimdall.authorization.completed") != 3 {
		t.Fatal("unsafe or missing audit")
	}
}
