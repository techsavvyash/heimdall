package binding

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestSharedBindingValidation(t *testing.T) {
	var fixture struct {
		Scope           Scope
		Subject, Secret string
		Cases           []struct {
			Name, Op, Secret, Dispatch, ScopeIssuer, StoredIssuer string
			Evidence                                              json.RawMessage
			Error                                                 contract.Code
			Cancelled                                             bool
		}
	}
	raw, err := os.ReadFile("../../../../contracts/fixtures/binding-validation.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &fixture); err != nil || len(fixture.Cases) == 0 {
		t.Fatalf("invalid shared binding cases: %v", err)
	}
	for _, item := range fixture.Cases {
		t.Run(item.Name, func(t *testing.T) {
			scope := fixture.Scope
			if item.ScopeIssuer != "" {
				scope.Issuer = item.ScopeIssuer
			}
			digest := checkedDigest(t, fixture.Secret)
			evidence := Evidence{
				Kind: HumanEvidence, Source: AuthorizationCode, Issuer: fixture.Scope.Issuer,
				Subject: fixture.Subject, ClientID: scope.ClientID, Audience: []string{scope.Audience},
				Active: true, ExpiresAt: time.Now().Add(time.Minute).UnixMilli(),
				ProofID: strings.Repeat("a", 64), FlowDigest: digest,
			}
			kind := HumanFamily
			switch item.Op {
			case "machine":
				kind = AgentFamily
				evidence.Kind, evidence.Source = MachineEvidence, MachineAssertion
				evidence.ClientID, evidence.KeyID = evidence.Subject, "key-a"
			case "refresh":
				evidence.Source, evidence.FlowDigest = RefreshExchange, ""
			}
			if item.Evidence != nil && json.Unmarshal(item.Evidence, &evidence) != nil {
				t.Fatal("malformed shared evidence")
			}
			stored := Evidence{Issuer: scope.Issuer, Subject: fixture.Subject}
			if item.StoredIssuer != "" {
				stored.Issuer = item.StoredIssuer
			}
			script := &scriptedDB{result: testFamily(t, stored, kind, 1)}
			store := openScript(t, script)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if item.Cancelled {
				cancel()
			}
			secret := fixture.Secret
			if item.Secret != "" {
				secret = item.Secret
			}
			var family Family
			var issued IssuedFamily
			var err error
			switch item.Op {
			case "verify":
				family, err = store.Verify(ctx, scope, secret, nil)
			case "machine":
				issued, err = store.IssueMachine(ctx, scope, MachineIssue{
					Flow: secret, Evidence: evidence, ExpiresAt: time.Now().Add(2 * time.Minute).UnixMilli(),
					CredentialID: "slot", ExecutionID: "execution",
				})
				family = issued.Family
			case "refresh":
				family, err = store.Finish(ctx, scope, FinishRefresh{
					Handle: secret, Attempt: secret, Evidence: evidence, RefreshDigest: strings.Repeat("c", 64),
				})
			default:
				issued, err = store.IssueHuman(ctx, scope, HumanIssue{
					Flow: secret, Evidence: evidence, ExpiresAt: time.Now().Add(2 * time.Minute).UnixMilli(),
				})
				family = issued.Family
			}
			if item.Error == "" {
				var expected Family
				if json.Unmarshal([]byte(script.result), &expected) != nil || err != nil ||
					family != expected {
					t.Fatalf("valid binding family was not preserved: %v", err)
				}
			} else if !errors.Is(err, contract.NewError(item.Error, "")) {
				t.Fatalf("expected %s, got %v", item.Error, err)
			}
			if item.Dispatch == "" {
				if script.opts.Isolation != 0 || script.settings != "" || script.query != "" {
					t.Fatal("invalid binding reached the database")
				}
				return
			}
			request := script.request(t)
			if request.Op != item.Dispatch || strings.Contains(script.payload, fixture.Secret) {
				t.Fatal("incorrect or unsafe SQL projection")
			}
			if item.Dispatch == "issue" && (request.Flow != digest || request.FlowDigest != digest) ||
				item.Dispatch != "issue" && request.Handle != digest ||
				item.Op == "machine" && (request.KeyID != "key-a" || request.CredentialID != "slot" || request.ExecutionID != "execution") {
				t.Fatal("SQL projection lost the verified flow or execution binding")
			}
		})
	}
}
