package identity

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestBoundHuman(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/fixtures/bound-human.json")
	var f struct {
		Issuer, Audience, Subject, ClientID, Nonce, Access, Absent, Login, Future, Missing string
		Now                                                                                int64
		JWKS                                                                               json.RawMessage
	}
	if err != nil || json.Unmarshal(raw, &f) != nil {
		t.Fatal("fixture")
	}
	v, err := NewIdentityVerifier(StatusConfig{Config: Config{f.Issuer, f.Audience, f.Issuer + "/keys", "production"}, ProductID: "ledger", Environment: "production", PolicyVersion: "v1", ClientID: "confidential-web"}, func(context.Context) (string, error) { return "test", nil }, Gate{Check: func(context.Context, Identity) (bool, error) { return false, nil }, Invalidate: func(context.Context, Negative) error { return nil }}, func() time.Time { return time.UnixMilli(f.Now) })
	if err != nil {
		t.Fatal(err)
	}
	status := map[string]any{"active": true, "iss": f.Issuer, "sub": f.Subject, "client_id": f.ClientID, "aud": f.Audience, "exp": f.Now/1000 + 3600}
	calls := 0
	v.tokens.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/keys"):
			return response(string(f.JWKS), 200), nil
		case strings.HasSuffix(r.URL.Path, "/introspect"):
			calls++
			data, _ := json.Marshal(status)
			return response(string(data), 200), nil
		default:
			return response(`{"user":{"state":"USER_STATE_ACTIVE","userId":"alex-42","human":{}}}`, 200), nil
		}
	})
	ctx := context.Background()
	if _, e := v.Verify(ctx, f.Access, "bearer"); e != nil {
		t.Fatal(e)
	}
	actor, e := v.VerifyClient(ctx, f.Access, f.ClientID)
	if e != nil || actor.ClientID() != f.ClientID || actor.Identity().Subject != f.Subject || calls != 2 {
		t.Fatal("live client verification", e, calls)
	}
	denied := func(token, clientID string) {
		t.Helper()
		if _, e := v.VerifyClient(ctx, token, clientID); !errors.Is(e, contract.ErrUnauthenticated) {
			t.Fatal("unexpected client result", e)
		}
	}
	denied(f.Absent, f.ClientID)
	denied(f.Access, "other")
	status["client_id"] = "other"
	denied(f.Access, f.ClientID)
	status["client_id"] = f.ClientID
	status["active"] = false
	denied(f.Access, f.ClientID)
	if calls != 4 {
		t.Fatal("expected live checks", calls)
	}
	login := func(token string) (*VerifiedToken, error) {
		return v.tokens.VerifyIDToken(ctx, token, f.ClientID, f.Nonce, f.Access, "", nil)
	}
	if evidence, e := login(f.Login); e != nil || evidence.AuthenticatedAt() != f.Now-900000 {
		t.Fatal("incorrect auth_time", e)
	}
	if evidence, e := login(f.Missing); e != nil || evidence.AuthenticatedAt() != 0 {
		t.Fatal("guessed auth_time", e)
	}
	if _, e := login(f.Future); !errors.Is(e, contract.ErrUnauthenticated) {
		t.Fatal("future auth_time", e)
	}
}
