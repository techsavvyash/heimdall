package heimdall

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

func TestHumanExecutionProofParity(t *testing.T) {
	raw, err := os.ReadFile("../../contracts/fixtures/human-execution-proof.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Scope    execution.Scope
		Workload HumanWorkload
		Cases    []struct {
			Name, Handle, Sender, Digest, Error string
			ExpiresAt                           int64
		}
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	registry, err := execution.NewRegistry([]execution.ClientPolicy{{
		ClientID: fixture.Workload.ClientID, Principals: []string{"human"}, Modes: []string{"independent"}, AllGranted: true,
	}}, func(string, string) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	v, err := identity.NewIdentityVerifier(identity.StatusConfig{
		Config: identity.Config{Issuer: fixture.Scope.Issuer, Audience: fixture.Scope.Audience,
			JWKSURI: fixture.Scope.Issuer + "/keys", Profile: "production"},
		ProductID: fixture.Scope.ProductID, Environment: fixture.Scope.Environment,
		PolicyVersion: "fixture", ClientID: fixture.Workload.ClientID,
	}, func(context.Context) (string, error) { return "fixture", nil }, identity.Gate{
		Check:      func(context.Context, identity.Identity) (bool, error) { return false, nil },
		Invalidate: func(context.Context, identity.Negative) error { return nil },
	}, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	verified := func(expiry time.Time) *Principal {
		p, err := v.BindExecution(identity.ExecutionIdentity{
			Actor: fixture.Workload.Actor, ClientID: fixture.Workload.ClientID, ExpiresAt: expiry.UnixMilli(),
			Audit:  map[string]any{},
			Check:  func(context.Context, string, bool) error { return nil },
			Allows: func(context.Context, identity.BusinessTarget) (bool, error) { return true, nil },
		})
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	first := verified(time.Now().Add(time.Minute))
	refreshed := verified(time.Now().Add(2 * time.Minute))
	for _, vector := range fixture.Cases {
		t.Run(vector.Name, func(t *testing.T) {
			workload := fixture.Workload
			workload.ExpiresAt, workload.SenderBinding = vector.ExpiresAt, vector.Sender
			const opaque = "host-opaque-evidence"
			x := Executions{
				scope: fixture.Scope, registry: registry,
				human: func(_ context.Context, evidence any) (HumanWorkload, error) {
					if evidence != opaque {
						return HumanWorkload{}, errors.New("internal binding was passed to the host")
					}
					return workload, nil
				},
			}
			sessionDigest, err := binding.SecretDigest(vector.Handle)
			if err != nil {
				t.Fatal(err)
			}
			assignment, proof, err := x.humanEvidence(context.Background(), first, sessionDigest, opaque)
			if vector.Error != "" {
				if !errors.Is(err, contract.ErrUnauthenticated) {
					t.Fatal(err)
				}
				return
			}
			if err != nil || proof.ProofDigest != vector.Digest {
				t.Fatal("unexpected assignment proof", err)
			}
			_, freshProof, err := x.humanEvidence(context.Background(), refreshed, sessionDigest, opaque)
			if err != nil || freshProof != proof {
				t.Fatal("refreshed identity changed the assignment proof", err)
			}
			encoded, err := json.Marshal(assignment)
			if err != nil || strings.Contains(string(encoded), vector.Handle) ||
				strings.Contains(string(encoded), vector.Sender) || strings.Contains(string(encoded), sessionDigest) {
				t.Fatal("host assignment includes credential material")
			}
		})
	}
}

func TestHumanWorkloadCallbackFailureAndCancellation(t *testing.T) {
	x := Executions{human: func(context.Context, any) (HumanWorkload, error) {
		return HumanWorkload{}, errors.New("private host failure")
	}}
	if _, err := x.humanWorkload(context.Background(), nil); !errors.Is(err, contract.ErrUnavailable) {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	x.human = func(context.Context, any) (HumanWorkload, error) {
		cancel()
		return HumanWorkload{WorkloadID: "late"}, nil
	}
	if value, err := x.humanWorkload(ctx, nil); value != (HumanWorkload{}) || !errors.Is(err, contract.ErrCancelled) {
		t.Fatal(value, err)
	}
}
