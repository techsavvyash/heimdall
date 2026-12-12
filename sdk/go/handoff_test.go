package heimdall

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

func handoffFixture(t *testing.T, name string, result any) {
	t.Helper()
	raw, err := os.ReadFile("../../contracts/fixtures/" + name)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, result); err != nil {
		t.Fatal(err)
	}
}

func handoffAuthentication(t *testing.T, appendAudit auditflow.Append) (*Client, configuration.Config, *Principal, delegation.ExecutionEvidence, map[string]any) {
	t.Helper()
	var fixture struct {
		Cases []struct {
			Name  string
			Actor map[string]any
		}
	}
	handoffFixture(t, "execution-audit.json", &fixture)
	var recorded map[string]any
	for _, row := range fixture.Cases {
		if row.Name == "agent delegated" {
			recorded = row.Actor
		}
	}
	issuer, subject := recorded["issuer"].(string), recorded["subject"].(string)
	audit := recorded["execution"].(map[string]any)
	client := audit["clientId"].(string)
	cfg := configuration.Config{ProductID: "ledger", Environment: "production", Issuer: issuer, Audience: "api", ManifestVersion: 1}
	cfg.OpenFGA.ModelID = "model"
	status := identity.StatusConfig{
		Config:    identity.Config{Issuer: issuer, Audience: cfg.Audience, JWKSURI: issuer + "/keys", Profile: "production"},
		ProductID: cfg.ProductID, Environment: cfg.Environment, PolicyVersion: "v1", ClientID: "web",
	}
	gate := identity.Gate{
		Check:      func(context.Context, identity.Identity) (bool, error) { return false, nil },
		Invalidate: func(context.Context, identity.Negative) error { return nil },
	}
	auth, err := auditflow.NewAuthentication(status, func(context.Context) (string, error) { return "test", nil }, gate, appendAudit, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	if err := auth.EnableBoundSessions(func(context.Context, string, string, bool) (auditflow.BoundIdentity, error) {
		return auditflow.BoundIdentity{}, errors.New("unexpected fallback to unbound caller")
	}); err != nil {
		t.Fatal(err)
	}
	registry, err := execution.NewRegistry([]execution.ClientPolicy{{
		ClientID: client, Principals: []string{"agent"}, Modes: []string{"delegated"},
		Permissions: []execution.ClientRule{{Permission: "read"}},
	}}, func(p, k string) bool { return p == "read" })
	if err != nil || auth.EnableClients(registry) != nil {
		t.Fatal(err)
	}
	evidence := delegation.ExecutionEvidence{
		Executor: delegation.ActorRef{Issuer: issuer, Subject: subject, Kind: "agent"}, ClientID: client,
		Audience: cfg.Audience, ExecutionID: "execution", Mode: delegation.Delegated, AuthorityID: "parent", ProofDigest: strings.Repeat("a", 64),
	}
	principal, err := auth.VerifyExecution(context.Background(), func(context.Context) (identity.ExecutionIdentity, error) {
		return identity.ExecutionIdentity{
			Actor: execution.Person(evidence.Executor), ClientID: client, ExpiresAt: time.Now().Add(time.Minute).UnixMilli(),
			Context: identity.ExecutionContext{WorkspaceID: "north", Mode: string(evidence.Mode), Authority: execution.Person{Kind: "human", Issuer: issuer, Subject: "maya"}},
			Audit:   audit, Evidence: evidence,
			Check: func(context.Context, string, bool) error { return nil },
			Allows: func(context.Context, identity.BusinessTarget) (bool, error) {
				return false, errors.New("wrong authority path")
			},
		}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return &Client{authentication: auth}, cfg, principal, evidence, recorded
}

func TestHandoffAuditParity(t *testing.T) {
	var fixture struct {
		Cases []struct {
			Name, EngineError, FailAudit, Outcome, Decision, Policy, Reason string
			Cancel                                                          bool
		}
	}
	handoffFixture(t, "handoff-audit.json", &fixture)
	for _, vector := range fixture.Cases {
		t.Run(vector.Name, func(t *testing.T) {
			var events []map[string]any
			appendAudit := func(ctx context.Context, event map[string]any) (AuditReceipt, error) {
				if ctx.Err() != nil {
					return AuditReceipt{}, ctx.Err()
				}
				events = append(events, event)
				if event["eventType"] == vector.FailAudit {
					return AuditReceipt{}, errors.New("test audit rejection")
				}
				digest, err := contract.AuditDigest(event)
				return AuditReceipt{
					ProductID: "ledger", Environment: "production", EventID: event["eventId"].(string),
					RecordedAt: int64(event["recordedAt"].(float64)), PayloadDigest: digest,
				}, err
			}
			client, cfg, actor, evidence, recorded := handoffAuthentication(t, appendAudit)
			events = nil
			a := newHandoffs(client, cfg, Options{PolicyVersion: "v1", Storage: RuntimeStorage{AppendAudit: appendAudit}}, nil)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			calls := 0
			want := HandoffReceipt{Kind: "grant", RecordReference: delegation.RecordReference{ID: "grant", Revision: 1}}
			operation := handoffOperation{"delegation.create", "delegation", want.ID, "operation"}
			got, err := a.run(ctx, actor, a.scope("north"), operation, func(_ context.Context, caller delegation.Caller) (HandoffReceipt, error) {
				calls++
				if caller.Actor != evidence.Executor || caller.ClientID != evidence.ClientID || caller.Audience != evidence.Audience ||
					caller.Execution == nil || *caller.Execution != evidence || events[0]["eventType"] != "heimdall.authorization.requested" {
					return HandoffReceipt{}, fmt.Errorf("caller or durable authorization intent missing")
				}
				if vector.Cancel {
					cancel()
				}
				if vector.EngineError != "" {
					return HandoffReceipt{}, contract.NewError(contract.Code(vector.EngineError), operation.operationID)
				}
				return want, nil
			})
			switch {
			case vector.Outcome == "confirmed":
				if err != nil || got != want {
					t.Fatal(got, err)
				}
			default:
				var known *contract.Error
				if !errors.As(err, &known) || string(known.Code) != vector.Outcome || known.Code == contract.OutcomeUnknown && known.OperationID != operation.operationID {
					t.Fatal(err)
				}
			}
			if (calls == 0) != (vector.FailAudit == "heimdall.authorization.requested") {
				t.Fatal("unexpected engine call count", calls)
			}
			if !reflect.DeepEqual(events[0]["actor"], recorded) {
				t.Fatal("authorization actor was changed")
			}
			var decision, policy map[string]any
			for _, event := range events {
				switch event["eventType"] {
				case "heimdall.authorization.completed":
					decision = event
				case "heimdall.policy.completed":
					policy = event
				}
			}
			if vector.Cancel {
				if decision["outcome"] != "cancelled" && decision["outcome"] != "unavailable" {
					t.Fatal("missing cancellation outcome")
				}
			} else if outcome, _ := decision["outcome"].(string); outcome != vector.Decision {
				t.Fatal("wrong decision outcome", outcome)
			}
			outcome, _ := policy["outcome"].(string)
			reason, _ := policy["reasonCode"].(string)
			if outcome != vector.Policy || reason != vector.Reason {
				t.Fatal("wrong policy outcome", outcome, reason)
			}
			if vector.Policy != "" && (policy["operationId"] != operation.operationID || !reflect.DeepEqual(policy["actor"], recorded)) {
				t.Fatal("policy event lost the verified actor or operation reference")
			}
		})
	}
}
