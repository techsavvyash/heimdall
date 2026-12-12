package heimdall

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/outbound"
)

func TestOutboundAuthorizationCorrelatesRequiredChecksAndExactEffect(t *testing.T) {
	for _, release := range []bool{true, false} {
		ctx := context.Background()
		actor := &Principal{}
		principal := outbound.Actor{Kind: "human", Issuer: "https://id.example", Subject: "mira"}
		identity := outbound.Identity{Actor: principal, Authority: principal, Mode: "independent"}
		request := outbound.Request{
			Scope:  outbound.Scope{ProductID: "ledger", Environment: "test", WorkspaceID: "west"},
			Action: "report.send", OperationID: "operation_1",
		}
		resource := outbound.Resource{Type: "report", ID: "report_7", Incarnation: "report_inc_3"}
		evidence := outbound.Evidence{
			Request: request, Identity: identity, EffectDigest: strings.Repeat("b", 64),
			DecisionDigest: strings.Repeat("c", 64),
			Effect: outbound.Effect{
				ConnectionID: "connection_id", ConnectionGeneration: 1, AccountID: "account",
				DestinationID: "channel", ContentDigest: strings.Repeat("a", 64), Resource: resource,
			},
		}
		var events []string
		actionChecks := 0
		checkScope := func(c context.Context, a *Principal, r outbound.Request, parent string) {
			t.Helper()
			if c != ctx || a != actor || r != request || parent != "parent_1" {
				t.Errorf("received incorrect audit scope: %+v parent=%q", r, parent)
			}
		}
		authorize := newOutboundAuthorization(outboundAuthorizationPorts{
			now: func() time.Time { return time.UnixMilli(3000) },
			audit: func(c context.Context, a *Principal, r outbound.Request, evaluate func(context.Context, string) (bool, error)) (bool, error) {
				checkScope(c, a, r, "parent_1")
				events = append(events, "outer requested")
				allowed, err := evaluate(c, "parent_1")
				events = append(events, "outer completed")
				return allowed, err
			},
			workspace: func(c context.Context, a *Principal, r outbound.Request, permission, parent string) (bool, error) {
				checkScope(c, a, r, parent)
				events = append(events, permission)
				if permission == request.Action {
					actionChecks++
				}
				return actionChecks < 2 || release, nil
			},
			resource: func(c context.Context, a *Principal, r outbound.Request, check outbound.Check, parent string) (outbound.CheckDecision, error) {
				checkScope(c, a, r, parent)
				if check.Resource == nil || *check.Resource != resource || check.Attributes["actor.flag"] != true {
					t.Error("missing exact resource or attributes")
				}
				events = append(events, "export")
				return outbound.CheckDecision{Allowed: true, BindingDigest: strings.Repeat("e", 64)}, nil
			},
			identity: func(c context.Context, a *Principal, r outbound.Request) (outbound.Identity, time.Time, error) {
				checkScope(c, a, r, "parent_1")
				events = append(events, "identity")
				return identity, time.UnixMilli(2500), nil
			},
			effect: func(c context.Context, a *Principal, exact outbound.Evidence, parent string) (bool, error) {
				checkScope(c, a, exact.Request, parent)
				if exact != evidence {
					t.Errorf("bound effect was changed: %+v", exact)
				}
				events = append(events, "effect committed")
				return true, nil
			},
		})
		allowed, err := authorize(ctx, actor, request, func(c context.Context, auth outbound.Authorization) (outbound.Evidence, error) {
			if auth.Identity != identity || auth.AuthenticatedAt.UnixMilli() != 2500 || auth.Now().UnixMilli() != 3000 {
				t.Error("verified identity or clock changed")
			}
			workspace, err := auth.Check(c, outbound.Check{Permission: "workspace.read"})
			if err != nil || !workspace.Allowed {
				t.Errorf("workspace check was not released: %+v, %v", workspace, err)
			}
			item, err := auth.Check(c, outbound.Check{
				Permission: "export", Resource: &resource, Attributes: map[string]any{"actor.flag": true},
			})
			if err != nil || !item.Allowed || item.BindingDigest != strings.Repeat("e", 64) {
				t.Errorf("resource check was not bound: %+v, %v", item, err)
			}
			return evidence, nil
		})
		expected := []string{"outer requested", "report.send", "identity", "workspace.read", "export", "report.send"}
		if release {
			expected = append(expected, "effect committed")
		}
		expected = append(expected, "outer completed")
		if err != nil || allowed != release || !slices.Equal(events, expected) {
			t.Errorf("allowed=%v, error=%v, audit sequence=%v, expected release=%v sequence=%v", allowed, err, events, release, expected)
		}
	}
}
