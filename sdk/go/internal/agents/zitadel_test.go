package agents

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestSharedProviderRegistration(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/fixtures/v06-agent-registration.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures struct {
		Cases []struct {
			Name, Outcome, TotalResult, MachineOrganization, KeyOrganization string
			ExpirationDate                                                   *string
			RequireKeyExpiry, HasSecret                                      bool
		}
	}
	if json.Unmarshal(raw, &fixtures) != nil || len(fixtures.Cases) == 0 {
		t.Fatal("invalid machine registration fixture")
	}
	for _, test := range fixtures.Cases {
		t.Run(test.Name, func(t *testing.T) {
			coalesce := func(value, fallback string) string {
				if value == "" {
					return fallback
				}
				return value
			}
			key := fields{"id": "key", "userId": "machine", "organizationId": coalesce(test.KeyOrganization, "organization")}
			if test.ExpirationDate == nil {
				key["expirationDate"] = time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano)
			} else if *test.ExpirationDate != "" {
				key["expirationDate"] = *test.ExpirationDate
			}
			handler := http.NewServeMux()
			handler.HandleFunc("GET /v2/users/machine", func(w http.ResponseWriter, _ *http.Request) {
				_ = json.NewEncoder(w).Encode(fields{"user": fields{
					"userId": "machine", "state": "USER_STATE_ACTIVE",
					"details": fields{"resourceOwner": coalesce(test.MachineOrganization, "organization")},
					"machine": fields{"accessTokenType": "ACCESS_TOKEN_TYPE_JWT", "hasSecret": test.HasSecret},
				}})
			})
			handler.HandleFunc("POST /v2/users/keys/search", func(w http.ResponseWriter, _ *http.Request) {
				_ = json.NewEncoder(w).Encode(fields{
					"pagination": fields{"totalResult": coalesce(test.TotalResult, "1")},
					"result":     []fields{key},
				})
			})
			server := httptest.NewServer(handler)
			defer server.Close()
			provider := zitadelProvider{issuer: server.URL, client: server.Client(), options: ZitadelOptions{
				OrganizationID: "organization", RequireKeyExpiry: test.RequireKeyExpiry,
				ManagementCredential: func(context.Context) (string, error) { return "example-credential", nil },
			}}
			_, err := provider.checkRegistration(t.Context(), "machine", "key")
			outcome := "accepted"
			if errors.Is(err, contract.ErrUnauthenticated) {
				outcome = "unauthenticated"
			} else if err != nil {
				t.Fatalf("unexpected authenticated provider response category: %v", err)
			}
			if outcome != test.Outcome {
				t.Fatalf("got %q, want %q", outcome, test.Outcome)
			}
		})
	}
}
