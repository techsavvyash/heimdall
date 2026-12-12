package identity

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestBrowserOIDCExchange(t *testing.T) {
	var f struct {
		ClientID, ClientSecret, Audience, Subject, Code, Nonce, Verifier string
		Cases, FederationCases                                           []struct{ Name, Error string }
		FederatedSession                                                 FederatedSessionBinding
		RegisteredAudienceCases                                          []struct {
			Name, AuthorizedParty, Error string
			Claims, Registrations        []string
		}
	}
	raw, err := os.ReadFile("../../../../contracts/fixtures/browser-oidc.json")
	if err != nil || json.Unmarshal(raw, &f) != nil {
		t.Fatal("invalid exchange fixture", err)
	}
	var discovery struct {
		Issuer   string
		Metadata map[string]any
	}
	raw, err = os.ReadFile("../../../../contracts/fixtures/oidc-discovery.json")
	if err != nil || json.Unmarshal(raw, &discovery) != nil {
		t.Fatal("invalid discovery fixture", err)
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	encode := base64.RawURLEncoding.EncodeToString
	jwks := map[string]any{"keys": []map[string]string{{
		"kty": "RSA", "kid": "test", "n": encode(key.N.Bytes()), "e": "AQAB",
	}}}
	sign := func(issuer string, claims jwt.MapClaims) string {
		claims["iss"], claims["iat"], claims["exp"] = issuer, time.Now().Unix(), time.Now().Add(5*time.Minute).Unix()
		token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
		token.Header["kid"] = "test"
		raw, err := token.SignedString(key)
		if err != nil {
			t.Error(err)
		}
		return raw
	}
	var mode atomic.Value
	mode.Store("")
	var posts atomic.Int64
	const redirect = "https://ledger.example.test/auth/callback"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		issuer := "http://" + r.Host
		if r.URL.Path == strings.TrimPrefix(discovery.Metadata["jwks_uri"].(string), discovery.Issuer) {
			_ = json.NewEncoder(w).Encode(jwks)
			return
		}
		if r.URL.Path == "/.well-known/openid-configuration" {
			metadata := map[string]any{}
			for name, value := range discovery.Metadata {
				if endpoint, ok := value.(string); ok && strings.HasPrefix(endpoint, discovery.Issuer) {
					value = issuer + strings.TrimPrefix(endpoint, discovery.Issuer)
				}
				metadata[name] = value
			}
			_ = json.NewEncoder(w).Encode(metadata)
			return
		}
		if r.URL.Path != strings.TrimPrefix(discovery.Metadata["token_endpoint"].(string), discovery.Issuer) {
			t.Error("unexpected request", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		posts.Add(1)
		username, password, ok := r.BasicAuth()
		if !ok || username != f.ClientID || password != "fixture%3Asecret%2B*%7E" ||
			r.Method != http.MethodPost || r.ParseForm() != nil ||
			r.Form.Get("code") != f.Code || r.Form.Get("redirect_uri") != redirect ||
			r.Form.Get("code_verifier") != f.Verifier || r.Form.Get("grant_type") != "authorization_code" {
			t.Error("incorrect exchange request")
		}
		scenario := mode.Load().(string)
		switch scenario {
		case "redirect":
			http.Redirect(w, r, "/must-not-follow", http.StatusFound)
			return
		case "oversize":
			_, _ = w.Write([]byte(strings.Repeat(" ", 65537)))
			return
		case "invalid grant":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
			return
		}
		access := jwt.MapClaims{"aud": f.Audience, "sub": f.Subject}
		if scenario == "wrong access subject" {
			access["sub"] = "other"
		}
		if scenario == "wrong access audience" {
			access["aud"] = f.ClientID
		}
		accessToken := sign(issuer, access)
		digest := sha256.Sum256([]byte(accessToken))
		id := jwt.MapClaims{"aud": []string{f.ClientID}, "sub": f.Subject, "nonce": f.Nonce, "azp": f.ClientID, "at_hash": encode(digest[:16])}
		switch scenario {
		case "project and client audiences":
			id["aud"] = []string{f.ClientID, f.Audience}
		case "missing authorized party with two audiences":
			id["aud"] = []string{f.ClientID, f.Audience}
			delete(id, "azp")
		case "wrong nonce":
			id["nonce"] = "other"
		case "wrong ID audience":
			id["aud"] = f.Audience
		case "extra ID audience":
			id["aud"] = []string{f.ClientID, "other"}
		case "wrong authorized party":
			id["azp"] = "other"
		case "wrong access hash":
			id["at_hash"] = "other"
		}
		if strings.HasPrefix(scenario, "federated ") {
			id["sid"] = f.FederatedSession.SessionID
			id["auth_time"] = f.FederatedSession.VerifiedAt / 1000
			switch scenario {
			case "federated wrong session":
				id["sid"] = "other-session"
			case "federated wrong authentication time":
				id["auth_time"] = f.FederatedSession.VerifiedAt/1000 + 1
			case "federated missing authentication time":
				delete(id, "auth_time")
			}
		}
		_ = json.NewEncoder(w).Encode(tokenResponse{accessToken, sign(issuer, id), "refresh-fixture", "Bearer"})
	}))
	defer server.Close()
	ctx := context.Background()
	browser, err := NewBrowserOIDC(ctx, BrowserOIDCConfig{Issuer: server.URL, Profile: "loopback", ClientID: f.ClientID, Audience: f.Audience, ClientSecret: f.ClientSecret, RedirectURI: redirect})
	if err != nil {
		t.Fatal(err)
	}
	rawURL, err := browser.FederatedAuthorizationURL("state", f.Nonce, "pkce", "acme-org")
	authorization, parseErr := url.Parse(rawURL)
	if err != nil || parseErr != nil || !strings.Contains(authorization.Query().Get("scope"), " urn:zitadel:iam:org:id:acme-org") {
		t.Fatal("organization scope missing", err, parseErr)
	}
	if _, err := browser.FederatedAuthorizationURL("state", f.Nonce, "pkce", "acme openid"); !errors.Is(err, contract.ErrInvalidArgument) {
		t.Fatal("invalid organization accepted", err)
	}
	for _, scenario := range append(f.Cases, f.FederationCases...) {
		t.Run(scenario.Name, func(t *testing.T) {
			mode.Store(scenario.Name)
			before := posts.Load()
			claim := func() (string, string, error) {
				if scenario.Name == "claim uncertain" {
					return "", "", contract.ErrOutcomeUnknown
				}
				return f.Nonce, f.Verifier, nil
			}
			var result *BrowserTokens
			var err error
			if strings.HasPrefix(scenario.Name, "federated ") {
				binding := f.FederatedSession
				binding.Subject = f.Subject
				if scenario.Name == "federated wrong subject" {
					binding.Subject = "other"
				}
				result, err = browser.ExchangeFederated(ctx, f.Code, f.Nonce, f.Verifier, binding)
			} else {
				result, err = browser.Exchange(ctx, f.Code, claim)
			}
			if scenario.Error == "" {
				if err != nil || result == nil || result.Identity.Subject() != f.Subject || browser.verifier.Owns(result.Identity) || result.RefreshToken != "refresh-fixture" {
					t.Fatal("invalid exchange result", err)
				}
			} else if result != nil || !errors.Is(err, contract.NewError(contract.Code(scenario.Error), "")) {
				t.Fatal("unexpected exchange result", err)
			}
			want := int64(1)
			if scenario.Name == "claim uncertain" {
				want = 0
			}
			if posts.Load()-before != want {
				t.Fatal("incorrect exchange count")
			}
		})
	}
	for _, scenario := range f.RegisteredAudienceCases {
		t.Run(scenario.Name, func(t *testing.T) {
			token := sign(server.URL, jwt.MapClaims{"sub": f.Subject, "aud": scenario.Claims, "azp": scenario.AuthorizedParty, "nonce": f.Nonce})
			verified, err := browser.verifier.VerifyIDToken(ctx, token, f.ClientID, f.Nonce, "access", "zitadel-api", nil, scenario.Registrations...)
			if scenario.Error == "" {
				if err != nil || verified.Subject() != f.Subject {
					t.Fatal("registered audiences denied", err)
				}
			} else if !errors.Is(err, contract.NewError(contract.Code(scenario.Error), "")) {
				t.Fatal("unexpected audience result", err)
			}
		})
	}
}

func TestLiveBrowserExchange(t *testing.T) {
	raw := os.Getenv("HEIMDALL_TEST_BROWSER_EXCHANGE")
	if raw == "" {
		t.Skip("pinned provider integration")
	}
	var f struct {
		Config                             BrowserOIDCConfig
		Code, Nonce, PKCEVerifier, Subject string
		Federation                         *FederatedSessionBinding
		ExpectFederationDenied             bool
	}
	if json.Unmarshal([]byte(raw), &f) != nil {
		t.Fatal("invalid live exchange input")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	browser, err := NewBrowserOIDC(ctx, f.Config)
	if err != nil {
		t.Fatal(err)
	}
	var result *BrowserTokens
	if f.Federation != nil {
		result, err = browser.ExchangeFederated(ctx, f.Code, f.Nonce, f.PKCEVerifier, *f.Federation)
	} else {
		result, err = browser.Exchange(ctx, f.Code, func() (string, string, error) {
			return f.Nonce, f.PKCEVerifier, nil
		})
	}
	if f.ExpectFederationDenied {
		if result != nil || !errors.Is(err, contract.ErrUnauthenticated) {
			t.Fatal("wrong federation session was not rejected", err)
		}
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	if result.Identity.Subject() != f.Subject || result.AccessExpiresAt <= time.Now().UnixMilli() {
		t.Fatal("unexpected verified exchange result")
	}
	if f.Federation != nil {
		return
	}
	if result.RefreshToken == "" {
		t.Fatal("expected refresh token")
	}
	cfg := browser.verifier.config
	status, err := NewIdentityVerifier(StatusConfig{
		Config: cfg, ProductID: "probe", Environment: "test", PolicyVersion: "p1", ClientID: f.Config.ClientID,
	}, func(context.Context) (string, error) { return f.Config.ClientSecret, nil }, Gate{
		Check:      func(context.Context, Identity) (bool, error) { return false, nil },
		Invalidate: func(context.Context, Negative) error { return nil },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	principal, err := status.Verify(ctx, result.AccessToken, "bearer")
	if err != nil || principal.Identity().Subject != f.Subject {
		t.Fatal("live identity status failed", err)
	}
	access, replacement, err := browser.Refresh(ctx, result.RefreshToken)
	if err != nil || replacement == result.RefreshToken {
		t.Fatal("live refresh failed", err)
	}
	refreshed, err := status.Verify(ctx, access, "bearer")
	if err != nil || refreshed.Identity().Subject != f.Subject {
		t.Fatal("refreshed identity status failed", err)
	}

}

func TestPublicTokenEndpoint(t *testing.T) {
	var f struct{ Code, Verifier string }
	raw, e := os.ReadFile("../../../../contracts/fixtures/browser-oidc.json")
	if e != nil || json.Unmarshal(raw, &f) != nil {
		t.Fatal("fixture")
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.PostFormValue("client_id") != "native@ledger" {
			t.Error("unexpected credential")
		}
		n := calls.Add(1)
		if n == 1 && (r.PostFormValue("code_verifier") != f.Verifier || r.PostFormValue("grant_type") != "authorization_code") {
			t.Error("bad grant")
		}
		if n > 1 && r.PostFormValue("grant_type") != "refresh_token" {
			t.Error("bad refresh")
		}
		_ = json.NewEncoder(w).Encode(tokenResponse{"access", "id", "replacement", "Bearer"})
	}))
	defer server.Close()
	endpoint, err := NewTokenEndpoint(OIDCMetadata{Issuer: server.URL, TokenEndpoint: server.URL + "/token"}, "native@ledger", "")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if tokens, e := endpoint.Exchange(ctx, f.Code, "http://127.0.0.1/callback", f.Verifier); e != nil || tokens.IDToken != "id" {
		t.Fatal("exchange", e)
	}
	if _, next, e := endpoint.Refresh(ctx, "previous"); e != nil || next != "replacement" {
		t.Fatal("refresh", e)
	}
	if _, _, e := endpoint.Refresh(ctx, "replacement"); !errors.Is(e, contract.ErrUnauthenticated) {
		t.Fatal("reused credential", e)
	}
	if calls.Load() != 3 {
		t.Fatal("extra calls")
	}
}
