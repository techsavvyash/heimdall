package heimdall

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

func TestAgentAdministrationOperationReference(t *testing.T) {
	config := configuration.Config{ProductID: "ledger", Environment: "test", Issuer: "https://issuer.example"}
	target := AgentOperationTarget{OperationID: "register-1"}
	got := agentOperationDigest(config, "agents.register", target)
	const want = "ecab1e31fd5dd574d644e2ea1c24f0d51477039fab998aca4e5064eaa79dbde5"
	if got != want {
		t.Fatal("operation correlation differs from TypeScript")
	}
	target.CredentialID = "slot-2"
	if agentOperationDigest(config, "agents.register", target) == got {
		t.Fatal("operation correlation ignored the precise target")
	}
}

func TestAgentLoginAuditUsesDurableCorrelation(t *testing.T) {
	cfg := configuration.Config{ProductID: "ledger", Environment: "test", Issuer: "https://issuer.example"}
	var events []map[string]any
	unavailable := false
	auth, err := auditflow.NewAuthentication(identity.StatusConfig{
		Config:    identity.Config{Issuer: cfg.Issuer, Audience: "project", JWKSURI: cfg.Issuer + "/keys", Profile: "production"},
		ProductID: cfg.ProductID, Environment: cfg.Environment, PolicyVersion: "policy", ClientID: "web",
	}, func(context.Context) (string, error) { return "example-credential", nil }, identity.Gate{
		Check:      func(context.Context, identity.Identity) (bool, error) { return false, nil },
		Invalidate: func(context.Context, identity.Negative) error { return nil },
	}, func(_ context.Context, event map[string]any) (AuditReceipt, error) {
		if unavailable {
			return AuditReceipt{}, errors.New("private audit detail")
		}
		events = append(events, event)
		digest, err := contract.AuditDigest(event)
		return AuditReceipt{ProductID: cfg.ProductID, Environment: cfg.Environment, EventID: event["eventId"].(string),
			RecordedAt: int64(event["recordedAt"].(float64)), PayloadDigest: digest}, err
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	manager := &Agents{auth: auth, cfg: cfg, policyVersion: "policy"}
	challengeDigest := strings.Repeat("a", 64)
	if err := manager.recordLogin("agents.begin", 1000, challengeDigest, nil); err != nil {
		t.Fatal(err)
	}
	if err := manager.recordLogin("agents.issue", 1001, challengeDigest, ErrUnauthenticated); err != nil {
		t.Fatal(err)
	}
	begin, issue := events[0], events[1]
	if begin["eventType"] != "heimdall.agent_login.completed" || issue["eventType"] != "heimdall.authentication.completed" ||
		begin["requestId"] != issue["requestId"] || issue["requestId"] == challengeDigest || issue["outcome"] != "deny" ||
		issue["reasonCode"] != "unauthenticated" {
		t.Fatal("unexpected machine login audit events")
	}
	unavailable = true
	if err := manager.recordLogin("agents.issue", 1002, challengeDigest, nil); !errors.Is(err, ErrAuditUnavailable) {
		t.Fatal("machine login never releases a result without its audit receipt")
	}
}
