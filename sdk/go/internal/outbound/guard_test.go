package outbound

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type delivery struct {
	Revision int             `json:"revision"`
	Path     []string        `json:"path"`
	Labels   map[string]bool `json:"labels"`
}
type scenario struct {
	Name             string
	Change           string
	DenyAction       bool
	DenyCheck        string
	Unverified       bool
	AuthAge          *int64
	NoAuthTime       bool
	EmptyChecks      bool
	NoEvaluation     bool
	Audit            string
	RawURL           bool
	Approval         string
	Task             string
	Cancel           string
	Provider         string
	MutateAfterAudit bool
	Allow            bool
	Error            string
	Reads            int
	Calls            int
}
type guardFixture struct {
	Scope          Scope
	Action         string
	OperationKey   string
	OperationID    string
	EffectDigest   string
	DecisionDigest string
	NowMillis      int64
	Identity       Identity
	Effect         Effect
	Delivery       delivery
	Runs           []scenario
}

var providerRefusal = errors.New("provider_refused")

func TestGuard(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/fixtures/outbound-guard.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture guardFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, run := range fixture.Runs {
		t.Run(run.Name, func(t *testing.T) { runGuard(t, fixture, run) })
	}
}

type input struct{ Mode, Action string }

func runGuard(t *testing.T, fixture guardFixture, run scenario) {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if run.Cancel == "before" {
		cancel()
	}
	now := time.UnixMilli(fixture.NowMillis)
	identity := fixture.Identity
	if run.Task != "" {
		identity = Identity{
			Actor:     Actor{Kind: "agent", Issuer: "https://id.example", Subject: "worker"},
			Authority: fixture.Identity.Actor, Mode: "delegated", ExecutionID: "queued_task",
		}
	}
	caller := &struct{ id string }{"verified_actor"}
	request := Request{Scope: fixture.Scope, Action: fixture.Action, OperationID: fixture.OperationID}
	untrusted := input{Mode: "ignored", Action: "weak_action"}
	reads, dispatches, approvals, taskChecks := 0, 0, 0, 0
	audited := false
	var latest delivery

	verify := func(evidence Evidence) {
		if !reflect.DeepEqual(evidence.Identity, identity) || evidence.Request != request ||
			evidence.Effect.DestinationID != fixture.Effect.DestinationID {
			t.Errorf("wrong operation or verified identity: %+v", evidence)
		}
	}
	operation := Operation[input, delivery, string]{
		Action: fixture.Action, RecentAuthMaxAge: time.Second,
		Resolve: func(ctx context.Context, input input, scope Scope) (Resolution[delivery], error) {
			if input != untrusted || scope != fixture.Scope || ctx.Err() != nil {
				t.Errorf("incorrect scoped resolver call: %+v, %+v, %v", input, scope, ctx.Err())
			}
			reads++
			effect := fixture.Effect
			data := delivery{
				Revision: fixture.Delivery.Revision,
				Path:     append([]string(nil), fixture.Delivery.Path...),
				Labels:   map[string]bool{"resource.visible": fixture.Delivery.Labels["resource.visible"]},
			}
			if run.RawURL {
				effect.DestinationID = "https://example.invalid/private"
			}
			if reads == 2 {
				switch run.Change {
				case "account":
					effect.AccountID = "public_account"
				case "connection":
					effect.ConnectionID = "new_connection"
				case "generation":
					effect.ConnectionGeneration++
				case "destination":
					effect.DestinationID = "channel_public"
				case "content":
					effect.ContentDigest = strings.Repeat("d", 64)
				case "incarnation":
					effect.Resource.Incarnation = "new_inc"
				case "delivery":
					data.Revision++
				case "facts":
					effect.FactsDigest = strings.Repeat("e", 64)
				}
			}
			latest = data
			return Resolution[delivery]{Effect: effect, Delivery: data}, nil
		},
		RequireAll: func(resolved Resolution[delivery]) []Check {
			if run.EmptyChecks {
				return nil
			}
			return []Check{
				{Permission: "export", Resource: &resolved.Effect.Resource, Attributes: map[string]any{"resource.visible": true}},
				{Permission: "use", Resource: &Resource{Type: "connection", ID: resolved.Effect.ConnectionID, Incarnation: "connection_gen_7"}},
				{Permission: "post", Resource: &Resource{Type: "channel", ID: resolved.Effect.DestinationID, Incarnation: "channel_inc_1"}},
			}
		},
		Approval: func(_ context.Context, evidence Evidence) (bool, error) {
			verify(evidence)
			approvals++
			return run.Approval != "denied" && (run.Approval != "withdrawn" || approvals == 1), nil
		},
		Execute: func(c context.Context, resolved Resolution[delivery], evidence Evidence) (string, error) {
			if !audited || c != ctx || resolved.Effect != fixture.Effect || !reflect.DeepEqual(resolved.Delivery, fixture.Delivery) {
				t.Errorf("incorrect audited dispatch: audited=%v effect=%+v delivery=%+v", audited, resolved.Effect, resolved.Delivery)
			}
			verify(evidence)
			dispatches++
			switch run.Provider {
			case "timeout":
				return "", contract.NewError(contract.DeadlineExceeded, "untrusted_id")
			case "refused":
				return "", providerRefusal
			default:
				return "accepted", nil
			}
		},
	}
	if run.Task != "unregistered" {
		operation.TaskBinding = func(_ context.Context, evidence Evidence) (bool, error) {
			verify(evidence)
			taskChecks++
			if evidence.Identity.ExecutionID != "queued_task" {
				t.Error("wrong task reference")
			}
			return run.Task != "denied" && (run.Task != "revoked" || taskChecks == 1), nil
		}
	}
	guard := New(fixture.Scope, operation, func(c context.Context, a *struct{ id string }, r Request,
		confirm func(context.Context, Authorization) (Evidence, error)) (bool, error) {
		if a != caller || r != request || c != ctx {
			t.Errorf("wrong scoped authorization request: %+v, %+v", a, r)
		}
		switch {
		case run.Unverified:
			return false, contract.ErrUnauthenticated
		case run.Audit == "requested":
			return false, contract.ErrAuditUnavailable
		case run.DenyAction:
			return false, nil
		case run.NoEvaluation:
			return true, nil
		}
		authenticatedAt := now.Add(-time.Second)
		if run.AuthAge != nil {
			authenticatedAt = now.Add(-time.Duration(*run.AuthAge) * time.Millisecond)
		}
		if run.NoAuthTime {
			authenticatedAt = time.Time{}
		}
		evidence, err := confirm(c, Authorization{
			Now: func() time.Time { return now }, AuthenticatedAt: authenticatedAt, Identity: identity,
			Check: func(_ context.Context, check Check) (CheckDecision, error) {
				if check.Resource == nil {
					t.Error("required resource check lost its scope")
				}
				binding := strings.Repeat("c", 64)
				if reads == 2 && run.Change == "checked" {
					binding = strings.Repeat("f", 64)
				}
				return CheckDecision{Allowed: check.Permission != run.DenyCheck, BindingDigest: binding}, nil
			},
		})
		if err != nil {
			return false, err
		}
		verify(evidence)
		if evidence.EffectDigest != fixture.EffectDigest || evidence.DecisionDigest != fixture.DecisionDigest {
			t.Errorf("unexpected cross-language binding: %s, %s", evidence.EffectDigest, evidence.DecisionDigest)
		}
		if run.Audit == "completed" {
			return false, contract.ErrAuditUnavailable
		}
		audited = true
		if run.MutateAfterAudit {
			latest.Path[0] = "west"
			latest.Labels["resource.visible"] = false
		}
		if run.Cancel == "audited" {
			cancel()
		}
		return true, nil
	})
	result, err := guard(ctx, caller, untrusted, Invocation{OperationKey: fixture.OperationKey})
	switch {
	case run.Allow:
		if err != nil || result != "accepted" {
			t.Errorf("allow returned %q, %v", result, err)
		}
	case run.Provider == "refused":
		if result != "" || !errors.Is(err, providerRefusal) {
			t.Errorf("provider refusal lost: %q, %v", result, err)
		}
	default:
		var domain *contract.Error
		if result != "" || !errors.As(err, &domain) || string(domain.Code) != run.Error {
			t.Errorf("got %q, %v, want %s", result, err, run.Error)
		} else if run.Error == "outcome_unknown" && domain.OperationID != fixture.OperationID {
			t.Errorf("unknown outcome lost the scoped operation ID: %s", domain.OperationID)
		}
	}
	if reads != run.Reads || dispatches != run.Calls {
		t.Errorf("reads=%d dispatches=%d, want %d and %d", reads, dispatches, run.Reads, run.Calls)
	}
}

func TestOperationKeyScope(t *testing.T) {
	first := Scope{ProductID: "ledger", Environment: "test", WorkspaceID: "west"}
	second := first
	second.WorkspaceID = "north"
	args := []Invocation{{OperationKey: "job_1"}}
	a, errA := operationID(first, "report.send", args)
	b, errB := operationID(second, "report.send", args)
	c, errC := operationID(first, "report.send", args)
	if errA != nil || errB != nil || errC != nil || a != c || a == b {
		t.Fatalf("operation identifiers were not stable and scope-bound: %q, %q, %q", a, b, c)
	}
}
