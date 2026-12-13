package signin

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestProviderPasswordEmail(t *testing.T) {
	var discovery struct {
		Issuer   string
		Metadata map[string]any
	}
	raw, err := os.ReadFile("../../../../contracts/fixtures/oidc-discovery.json")
	if err != nil || json.Unmarshal(raw, &discovery) != nil {
		t.Fatal("invalid discovery fixture", err)
	}
	for _, scenario := range loadFixture(t).PasswordEmail {
		t.Run(scenario.Name, func(t *testing.T) {
			client := registrations[0]
			var attached atomic.Int64
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				encode := json.NewEncoder(w)
				switch r.URL.Path {
				case "/.well-known/openid-configuration":
					issuer := "http://" + r.Host
					metadata := make(map[string]any, len(discovery.Metadata))
					for key, value := range discovery.Metadata {
						if target, ok := value.(string); ok && strings.HasPrefix(target, discovery.Issuer) {
							value = issuer + strings.TrimPrefix(target, discovery.Issuer)
						}
						metadata[key] = value
					}
					_ = encode.Encode(metadata)
				case strings.TrimPrefix(discovery.Metadata["authorization_endpoint"].(string), discovery.Issuer):
					http.Redirect(w, r, "/login?authRequest=V2_request", http.StatusFound)
				case "/v2/sessions":
					_ = encode.Encode(map[string]any{"sessionId": "session", "sessionToken": "credential"})
				case "/v2/sessions/session":
					_ = encode.Encode(map[string]any{"session": map[string]any{"id": "session", "factors": map[string]any{
						"user":     map[string]string{"id": subject, "organizationId": organization},
						"password": map[string]string{"verifiedAt": time.UnixMilli(started).UTC().Format(time.RFC3339Nano)},
					}}})
				case "/v2/settings/login":
					_ = encode.Encode(map[string]any{"settings": map[string]bool{"allowUsernamePassword": true, "allowLocalAuthentication": true}})
				case "/v2/users/person-a":
					_ = encode.Encode(map[string]any{"user": map[string]any{
						"userId": subject, "state": "USER_STATE_ACTIVE", "details": map[string]string{"resourceOwner": organization},
						"human": map[string]any{"email": map[string]any{"email": "new@example.com", "isVerified": scenario.Verified}},
					}})
				case "/v2/users/person-a/authentication_methods":
					_ = encode.Encode(map[string][]string{"authMethodTypes": {"AUTHENTICATION_METHOD_TYPE_PASSWORD"}})
				case "/v2/oidc/auth_requests/V2_request":
					attached.Add(1)
					_ = encode.Encode(map[string]string{"callbackUrl": client.RedirectURI + "?state=expected&code=code"})
				default:
					t.Error("unexpected provider request", r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer server.Close()
			cfg := ZitadelConfig{Issuer: server.URL, Audience: scope.Audience, TransportProfile: "loopback", LoginCredential: "pat",
				ZitadelAPIAudience: "zitadel-api", Clients: []ClientRegistration{client},
				Introspection: IntrospectionCredentials{client.ClientID, client.ClientSecret}}
			if scenario.Registration {
				cfg.Registration = &PasswordRegistration{organization, "https://ledger.example/verify"}
			}
			provider, err := NewZitadelProvider(t.Context(), cfg)
			if err != nil {
				t.Fatal(err)
			}
			url, err := provider.AuthorizationURL(client, Authorization{State: "expected", Nonce: "bound", Challenge: pkce(secret())})
			if err != nil {
				t.Fatal(err)
			}
			_, err = provider.Password(t.Context(), PasswordInput{AuthorizationURL: url, Client: client, State: "expected", Identifier: subject, Password: "secret"})
			got := "redirect"
			if err != nil {
				got = err.Error()
			}
			if got != scenario.Outcome || (attached.Load() == 1) != (scenario.Outcome == "redirect") {
				t.Fatalf("outcome = %s, attached = %d, want %s", got, attached.Load(), scenario.Outcome)
			}
		})
	}
}
