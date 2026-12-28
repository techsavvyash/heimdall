package identity

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const oauthTestEpoch = 1800000000
const oauthTestClient = "https://oauth-client.example/metadata.json"

func oauthTestConfig(format string) OAuthTokenConfig {
	return OAuthTokenConfig{
		Issuer: "https://issuer.example/tenant", Resource: "https://product.example/mcp",
		JWKSURI: "https://issuer.example/tenant/jwks", IntrospectionEndpoint: "https://issuer.example/tenant/introspection",
		Profile: "production", Format: format, ClientID: "sdk@resource",
		ClientSecret: func(context.Context) (string, error) { return "test secret:*~", nil },
	}
}

func oauthTestNow() time.Time { return time.Unix(oauthTestEpoch, 0) }

func oauthTestJSON(t *testing.T, value any) string {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestOAuthJWTRequiresFreshConsistentIntrospection(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	encode := base64.RawURLEncoding.EncodeToString
	jwks := oauthTestJSON(t, map[string][]map[string]string{"keys": {{
		"kid": "oauth-test", "kty": "RSA", "alg": "RS256",
		"n": encode(key.N.Bytes()), "e": encode(big.NewInt(int64(key.E)).Bytes()),
	}}})
	config := oauthTestConfig("jwt")
	verifier, err := NewOAuthTokenVerifier(config, oauthTestNow)
	if err != nil {
		t.Fatal(err)
	}
	sign := func(typ string, claims jwt.MapClaims) string {
		t.Helper()
		token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
		token.Header["typ"], token.Header["kid"] = typ, "oauth-test"
		value, err := token.SignedString(key)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	signed := jwt.MapClaims{
		"iss": config.Issuer, "sub": "subject-1", "aud": []string{config.Resource},
		"client_id": oauthTestClient, "jti": "event-id", "scope": "write read",
		"iat": oauthTestEpoch - 1, "exp": oauthTestEpoch + 100,
	}
	raw := sign("Application/AT+JWT", signed)
	live := map[string]any{
		"active": true, "iss": config.Issuer, "sub": "subject-1", "aud": config.Resource,
		"client_id": oauthTestClient, "token_type": "bearer",
		"exp": oauthTestEpoch + 90, "scope": "read",
	}
	var inspections int
	verifier.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.String() {
		case config.JWKSURI:
			if r.Method != http.MethodGet || r.Header.Get("Authorization") != "" {
				t.Error("unexpected JWKS request")
			}
			return response(jwks, http.StatusOK), nil
		case config.IntrospectionEndpoint:
			inspections++
			client, secret, basic := r.BasicAuth()
			decodedClient, _ := url.QueryUnescape(client)
			decodedSecret, _ := url.QueryUnescape(secret)
			if r.Method != http.MethodPost || !basic || decodedClient != config.ClientID || decodedSecret != "test secret:*~" {
				t.Error("unexpected introspection authentication")
			}
			// ParseForm normally consumes this request in an HTTP handler.
			if err := r.ParseForm(); err != nil || r.PostForm.Get("token") != raw || r.PostForm.Get("token_type_hint") != "access_token" || len(r.PostForm) != 2 {
				t.Error("unexpected introspection form")
			}
			return response(oauthTestJSON(t, live), http.StatusOK), nil
		default:
			t.Error("unexpected provider request")
			return response("", http.StatusNotFound), nil
		}
	})
	ctx := context.Background()
	proof, err := verifier.Verify(ctx, raw)
	if err != nil || proof.Subject != "subject-1" || proof.ClientID != oauthTestClient || proof.TokenID != "event-id" ||
		!slices.Equal(proof.GrantedScopes, []string{"read"}) || proof.ExpiresAt != (oauthTestEpoch+90)*1000 {
		t.Fatal("expected proof with narrowed scopes and expiry", err)
	}
	live["active"] = false
	if _, err := verifier.Verify(ctx, raw); !errors.Is(err, contract.ErrUnauthenticated) {
		t.Fatal("expected revoked token to fail on its next use", err)
	}
	live["active"] = true
	for _, test := range []struct {
		name, claim string
		value       any
	}{
		{"different issuer", "iss", "https://elsewhere.example"},
		{"different subject", "sub", "other-subject"},
		{"different client", "client_id", "other-client"},
		{"different token identifier", "jti", "other-event-id"},
		{"extra audience", "aud", []string{config.Resource, "https://other.example/mcp"}},
		{"extra scope", "scope", "read admin"},
		{"later expiry", "exp", oauthTestEpoch + 101},
		{"future not before", "nbf", oauthTestEpoch + 1},
		{"refresh token", "token_use", "refresh"},
		{"sender binding", "cnf", nil},
	} {
		t.Run(test.name, func(t *testing.T) {
			original, present := live[test.claim]
			live[test.claim] = test.value
			if _, err := verifier.Verify(ctx, raw); !errors.Is(err, contract.ErrUnauthenticated) {
				t.Fatal("expected contradictory evidence to fail", err)
			}
			if present {
				live[test.claim] = original
			} else {
				delete(live, test.claim)
			}
		})
	}
	before := inspections
	if _, err := verifier.Verify(ctx, sign("JWT", signed)); !errors.Is(err, contract.ErrUnauthenticated) {
		t.Fatal("expected rejected token type", err)
	}
	signed["aud"] = []string{config.Resource, config.Resource}
	if _, err := verifier.Verify(ctx, sign("at+jwt", signed)); !errors.Is(err, contract.ErrUnauthenticated) {
		t.Fatal("expected rejected extra signed audience", err)
	}
	if inspections != before || before < 2 {
		t.Fatal("expected current evidence only for locally accepted input")
	}
}

func TestOAuthResourceContract(t *testing.T) {
	var fixture struct {
		Issuer, Resource, ClientID string
		Now                        int64
		Active                     map[string]any
		Cases                      []struct {
			Name, Result string
			Claims       map[string]any
		}
	}
	contents, err := os.ReadFile("../../../../contracts/fixtures/oauth-resource.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(contents, &fixture); err != nil {
		t.Fatal(err)
	}
	config := oauthTestConfig("opaque")
	config.Issuer, config.Resource = fixture.Issuer, fixture.Resource
	v, err := NewOAuthTokenVerifier(config, func() time.Time { return time.Unix(fixture.Now, 0) })
	if err != nil {
		t.Fatal(err)
	}
	if len(fixture.Cases) == 0 {
		t.Fatal("missing OAuth vectors")
	}
	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) {
			live := maps.Clone(fixture.Active)
			maps.Copy(live, c.Claims)
			body := oauthTestJSON(t, live)
			v.client.Transport = transport(func(*http.Request) (*http.Response, error) { return response(body, 200), nil })
			p, err := v.Verify(context.Background(), "opaque-access")
			if c.Result == "ok" {
				if err != nil || p.ClientID != fixture.ClientID || p.Subject != fixture.Active["sub"] {
					t.Fatal("expected verified grant", err)
				}
			} else if err == nil || err.Error() != c.Result {
				t.Fatalf("expected %s, got %v", c.Result, err)
			}
		})
	}
}

func TestOAuthOpaqueFormatAndMalformedProvider(t *testing.T) {
	config := oauthTestConfig("opaque")
	config.JWKSURI = ""
	verifier, err := NewOAuthTokenVerifier(config, oauthTestNow)
	if err != nil {
		t.Fatal(err)
	}
	live := oauthTestJSON(t, map[string]any{
		"active": true, "iss": config.Issuer, "sub": "subject-1", "aud": []string{config.Resource},
		"client_id": oauthTestClient, "token_type": "Bearer", "exp": oauthTestEpoch + 10,
	})
	const token = "opaque_~+-/token=="
	var calls int
	verifier.client.Transport = transport(func(*http.Request) (*http.Response, error) {
		calls++
		return response(live, http.StatusOK), nil
	})
	ctx := context.Background()
	for _, raw := range []string{"a.b.c", "opaque with whitespace", "bad=shape", strings.Repeat("a", 16385)} {
		if _, err := verifier.Verify(ctx, raw); !errors.Is(err, contract.ErrUnauthenticated) {
			t.Fatal("expected invalid opaque syntax", err)
		}
	}
	if calls != 0 {
		t.Fatal("invalid formats reached the provider")
	}
	proof, err := verifier.Verify(ctx, token)
	if err != nil || proof.ClientID != oauthTestClient || proof.TokenID != "" || len(proof.GrantedScopes) != 0 {
		t.Fatal("expected proof without optional token identifier and scopes", err)
	}
	for _, malformed := range []string{
		`{"active": "true"}`,
		`{"active":true,"\u0061ctive":false}`,
		`{"active":true}`,
		live[:len(live)-1] + `,"scope":"read  write"}`,
		strings.Repeat(" ", 65537) + live,
	} {
		live = malformed
		if _, err := verifier.Verify(ctx, token); !errors.Is(err, contract.ErrUnavailable) {
			t.Fatal("expected unusable provider response", err)
		}
	}
}

func TestOAuthPinsEndpointsAndDoesNotRedirectIntrospection(t *testing.T) {
	var forwarded atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		http.Error(w, "unexpected", http.StatusBadRequest)
	}))
	defer other.Close()
	issuer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/redirected", http.StatusTemporaryRedirect)
	}))
	defer issuer.Close()
	config := oauthTestConfig("opaque")
	config.Profile, config.Issuer, config.JWKSURI = "loopback", issuer.URL+"/tenant", ""
	config.IntrospectionEndpoint = other.URL + "/introspection"
	if _, err := NewOAuthTokenVerifier(config, oauthTestNow); !errors.Is(err, contract.ErrInvalidArgument) {
		t.Fatal("expected rejected unpinned introspection URL", err)
	}
	config.IntrospectionEndpoint = issuer.URL + "/tenant/introspection"
	config.JWKSURI = other.URL + "/keys"
	if _, err := NewOAuthTokenVerifier(config, oauthTestNow); !errors.Is(err, contract.ErrInvalidArgument) {
		t.Fatal("expected rejected unpinned JWKS URL", err)
	}
	config.JWKSURI = ""
	verifier, err := NewOAuthTokenVerifier(config, oauthTestNow)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifier.Verify(context.Background(), "opaque-token"); !errors.Is(err, contract.ErrUnavailable) || forwarded.Load() != 0 {
		t.Fatal("expected redirect failure without forwarding", err)
	}
}

func TestOAuthPreservesCancellationDuringCredentialRetrieval(t *testing.T) {
	config := oauthTestConfig("opaque")
	started := make(chan struct{})
	release := make(chan struct{})
	defer close(release)
	config.ClientSecret = func(context.Context) (string, error) {
		close(started)
		<-release
		return "secret", nil
	}
	verifier, err := NewOAuthTokenVerifier(config, oauthTestNow)
	if err != nil {
		t.Fatal(err)
	}
	verifier.client.Transport = transport(func(*http.Request) (*http.Response, error) {
		t.Error("unexpected provider request")
		return nil, errors.New("provider error")
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := verifier.Verify(ctx, "opaque-token")
		done <- err
	}()
	<-started
	cancel()
	if err := <-done; !errors.Is(err, contract.ErrCancelled) {
		t.Fatal("expected preserved cancellation", err)
	}
}
